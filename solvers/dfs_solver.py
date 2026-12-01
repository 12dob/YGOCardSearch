#!/usr/bin/env python3
"""YGO FTK DFS/Beam solver — 进程内驱动 ygo-judge 的 Duel，从真实起手搜索 FTK 操作序列。

比贪心强：DFS 枚举每个决策点的合法选项，启发式排序 + 剪枝，能处理仪式/解放/检索/多步超量这类复杂链。
架构：单个 Duel 实例 play([i]) 前进 / undo(1) 回退（引擎确定性重放），无需 fork。

用法:
  python3 dfs_solver.py --seed 3 --mutate +77098449:1    # 从银河眼卡组 seed=3 起手搜索
  python3 dfs_solver.py --setup board.json               # 自定义局面
  python3 dfs_solver.py --max-depth 40 --max-nodes 5000 --json
"""
from __future__ import annotations
import argparse, hashlib, importlib.util, json, os, re, sys, time
from pathlib import Path

HERE = Path(__file__).resolve().parent
YGO = Path(os.environ.get('YGO_JUDGE_DIR', '/Users/apple/.pi/agent/git/github.com/lukaznj/ygo-judge'))
os.environ['OCGCORE_LIB'] = str(YGO / 'build' / 'libocgcore.dylib')
sys.path.insert(0, str(YGO / 'src'))

from ygo_judge.cards import CardDB
from ygo_judge.scenario import Setup
from ygo_judge.duel import Duel, ChoiceError

# 复用 deck_sim 的卡组/起手逻辑
sp = importlib.util.spec_from_file_location('ds', HERE / 'deck_sim.py')
ds = importlib.util.module_from_spec(sp); sys.modules['ds'] = ds; sp.loader.exec_module(ds)
sp2 = importlib.util.spec_from_file_location('probe', HERE / 'ftk_probe.py')
probe = importlib.util.module_from_spec(sp2); sys.modules['probe'] = probe; sp2.loader.exec_module(probe)

DEFAULT_YDK = '/Users/apple/Library/Application Support/MyCardLibrary/ygopro2/deck/银河眼.ydk'

_cards = None
def cards_db():
    global _cards
    if _cards is None:
        _cards = CardDB()
    return _cards


def rank_option(label: str) -> int:
    t = label.lower()
    # 伤害/召唤/发动优先；结束回合/拒绝排后
    if 'end the turn' in t or t.strip() in ('no', 'cancel'): return 100
    if 'special summon' in t and 'extra deck' in t: return 0
    if 'activate' in t: return 2
    if 'special summon' in t: return 3
    if 'normal summon' in t: return 4
    if 'set ' in t: return 6
    if 'yes' == t.strip(): return 5
    if 'tribute' in t or 'release' in t: return 7
    if 'select' in t or 'choose' in t: return 10
    return 20


def board_key(d: Duel) -> str:
    # 用「LP + 场上 + 决策选项 + log 长度」做状态键。
    # 只用 board()/lp 会让所有未造成伤害的中间状态同键，DFS 被错误剪枝。
    try:
        b = d.board()
    except Exception:
        b = ''
    try:
        opts = '|'.join(o.label for o in d.decision.options) if d.decision else 'none'
    except Exception:
        opts = '?'
    raw = f'{d.lp}|{len(d.log)}|{opts}|{b}'
    return hashlib.md5(raw.encode()).hexdigest()[:12]


def advance_to_mp1(duel, cards, setup):
    """摆好局面后引擎可能停在 Draw/Standby 的触发窗口而非 Main Phase 1。
    自动选 Pass 推进到 MP1，返回 (推进后的 duel, 起手 responses)。
    不推进的话搜索会把跨回合阶段误当成先攻 MP1，伤害判定失真。"""
    for _ in range(30):
        dec = duel.decision
        if dec is None:
            break
        title = (dec.title or '').lower()
        if 'main phase 1' in title:
            break
        if ('draw phase' in title or 'standby phase' in title) and \
           any('pass' in o.label.lower() or 'don\'t respond' in o.label.lower() for o in dec.options):
            idx = next(i for i, o in enumerate(dec.options)
                       if 'pass' in o.label.lower() or 'don\'t respond' in o.label.lower())
            duel.play([idx])
            continue
        break
    return duel


def solve(setup_dict: dict, max_depth: int = 40, max_nodes: int = 5000,
          time_limit: float = 120.0) -> dict:
    cards = cards_db()
    # normalize 兼容模型传的大写 position / 未知字段（与 serve._normalize_setup 同语义）
    import importlib.util as _iu
    _sp = _iu.spec_from_file_location('srv_norm', str(HERE.parent / 'serve.py'))
    _srv = _iu.module_from_spec(_sp); sys.modules['srv_norm'] = _srv; _sp.loader.exec_module(_srv)
    setup = Setup.model_validate(_srv._normalize_setup(setup_dict)) if isinstance(setup_dict, dict) else Setup.model_validate(setup_dict)
    d = Duel(cards, setup)
    advance_to_mp1(d, cards, setup)   # 推进到 Main Phase 1，避免 Draw/Standby 窗口污染 FTK 判定
    best = {'lp': d.lp[1], 'damage': 0, 'path': []}
    nodes = 0
    # 基准 responses：含推进到 MP1 的 Pass 动作，所有分支从这里分叉（不受 undo 污染）
    base_resp = tuple(d.responses)
    t0 = time.time()
    seen = set()
    solution = None

    def dfs(depth: int, resp: tuple, labels: tuple) -> bool:
        nonlocal nodes, best, solution
        nodes += 1
        if nodes > max_nodes or time.time() - t0 > time_limit:
            return False
        try:
            dd = Duel(cards, setup, '', list(resp))
        except Exception:
            return False
        lp = dd.lp[1]
        if lp < best['lp']:
            best = {'lp': lp, 'damage': setup.p1.lp - lp, 'path': list(labels)}
        if lp <= 0:
            solution = list(labels)
            return True
        if dd.result or dd.turn > 1:
            return False
        dec = dd.decision
        if dec is None:
            return False
        title = (dec.title or '').lower()
        if ('battle phase' in title or 'end of the turn' in title or
            'draw phase' in title or 'standby phase' in title or 'main phase 2' in title):
            return False
        key = board_key(dd)
        if key in seen:
            return False
        seen.add(key)
        opts = sorted(range(len(dec.options)), key=lambda i: rank_option(dec.options[i].label))
        for i in opts:
            label = dec.options[i].label
            try:
                child = Duel(cards, setup, '', list(resp))
                child.play([i])
            except Exception:
                continue
            if dfs(depth + 1, tuple(child.responses), labels + (label,)):
                return True
            if nodes > max_nodes or time.time() - t0 > time_limit:
                return False
        seen.discard(key)
        return False

    hit = dfs(0, base_resp, ())
    return {
        'ok': True, 'hit_ftk': hit,
        'solution': [{'step': i, 'action': a} for i, a in enumerate(solution or [])],
        'best_lp': best['lp'], 'best_damage': best['damage'],
        'best_path': [{'step': i, 'action': a} for i, a in enumerate(best['path'])],
        'nodes': nodes, 'elapsed': round(time.time() - t0, 2),
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--ydk', default=DEFAULT_YDK)
    ap.add_argument('--seed', type=int, default=1)
    ap.add_argument('--mutate', action='append', default=[])
    ap.add_argument('--setup', help='自定义局面 JSON（覆盖 ydk）')
    ap.add_argument('--max-depth', type=int, default=40)
    ap.add_argument('--max-nodes', type=int, default=5000)
    ap.add_argument('--time-limit', type=float, default=120.0)
    ap.add_argument('--json', action='store_true')
    a = ap.parse_args()
    if a.setup:
        setup = json.loads(Path(a.setup).read_text())
    else:
        deck = probe.read_ydk(a.ydk)
        if a.mutate:
            deck = ds.apply_mutations(deck, a.mutate)
        setup = ds.build_setup(deck, a.seed)
    r = solve(setup, a.max_depth, a.max_nodes, a.time_limit)
    r['seed'] = a.seed
    r['hand'] = setup.get('p1', {}).get('hand', [])
    if a.json:
        print(json.dumps(r, ensure_ascii=False, indent=2))
    else:
        print(f"FTK={'达成' if r['hit_ftk'] else '未达成'}  最佳伤害 {r['best_damage']} (LP {r['best_lp']})")
        print(f"搜索节点 {r['nodes']}, 用时 {r['elapsed']}s, 路径长 {len(r['best_path'])}")
        if r['solution']:
            print('成功路径:')
            for s in r['solution'][:30]: print(f"  {s['step']:2d} {s['action'][:70]}")


if __name__ == '__main__':
    main()
