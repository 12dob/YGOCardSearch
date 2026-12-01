#!/usr/bin/env python3
"""YGO FTK Beam Search — 用真实引擎自动搜索能把对方 LP 打到 0 的操作序列。

架构：状态=responses 列表（Duel 可确定性重放重建）；每层重建 Duel、枚举所有合法
option、play 展开，按「伤害 + 展开潜力」打分保留 top-K。比 DFS 更能沿高潜力分支
深入，能搜出贪心/DFS 漏掉的窄链。

用法（用 dfs_solver.sh 同款 venv）:
  python3 beam_solver.py --ydk <deck.ydk> --seed 3 --beam 12 --depth 35
  python3 beam_solver.py --setup board.json --beam 16 --depth 40 --json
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

# 复用 deck_sim / ftk_probe 的卡组工具
def _load_mod(name, path):
    sp = importlib.util.spec_from_file_location(name, path)
    m = importlib.util.module_from_spec(sp); sys.modules[name] = m; sp.loader.exec_module(m)
    return m
ds = _load_mod('ds', HERE / 'deck_sim.py')
probe = _load_mod('probe', HERE / 'ftk_probe.py')

DEFAULT_YDK = '/Users/apple/Library/Application Support/MyCardLibrary/ygopro2/deck/银河眼(演示).ydk'
_cards = None
def cards_db():
    global _cards
    if _cards is None:
        _cards = CardDB()
    return _cards


def score(duel: Duel, setup_start_lp: int) -> float:
    """FTK 导向打分：伤害为主，展开潜力为辅。"""
    lp = duel.lp[1]
    dmg = setup_start_lp - lp
    s = float(dmg) * 10
    b = duel.board()
    # 场上超量怪兽数（含 materials: 的行）
    xyz = len(re.findall(r'materials:', b))
    s += xyz * 400
    # 素材总数
    mats = 0
    for line in b.splitlines():
        if 'materials:' in line:
            mats += len([x for x in line.split('materials:')[1].split(',') if x.strip()])
    s += mats * 80
    # 银河波动在场
    if 'Galaxy Wave' in b:
        s += 500
    # 额外卡组还有可叠卡（展开燃料）
    extra = len(re.findall(r'Extra Deck:.*', b))
    return s


def ftk_ok(duel: Duel) -> bool:
    return duel.lp[1] <= 0


def terminal(duel: Duel) -> bool:
    # 先攻 FTK 口径：跨回合或进战斗阶段即停
    if duel.turn > 1:
        return True
    if duel.result:
        return True
    d = duel.decision
    if d is None:
        return True
    t = (d.title or '').lower()
    if ('battle phase' in t or 'end of the turn' in t or
        'draw phase' in t or 'standby phase' in t or 'main phase 2' in t):
        return True
    return False


def advance_to_mp1(duel):
    """摆好局面后停在 Draw/Standby 触发窗口时，选 Pass 推进到 Main Phase 1。"""
    for _ in range(30):
        dec = duel.decision
        if dec is None:
            break
        t = (dec.title or '').lower()
        if 'main phase 1' in t:
            break
        if ('draw phase' in t or 'standby phase' in t) and \
           any('pass' in o.label.lower() or 'don\'t respond' in o.label.lower() for o in dec.options):
            idx = next(i for i, o in enumerate(dec.options)
                       if 'pass' in o.label.lower() or 'don\'t respond' in o.label.lower())
            duel.play([idx])
            continue
        break
    return duel


def search(setup_dict: dict, beam_width=12, depth=30, time_limit=180.0) -> dict:
    cards = cards_db()
    setup = Setup.model_validate(setup_dict)
    start_lp = setup.p2.lp
    t0 = time.time()
    # 状态: (responses tuple, path tuple)
    try:
        root = Duel(cards, setup)
        advance_to_mp1(root)   # 推进到 MP1，responses 含推进动作，重建时自动带上
        beam = [(tuple(root.responses), ())]
    except Exception as e:
        return {'ok': False, 'error': f'root failed: {e}'}
    best = {'lp': root.lp[1], 'damage': 0, 'path': []}
    seen = set()
    expansions = 0
    for dep in range(depth):
        if time.time() - t0 > time_limit or not beam:
            break
        candidates = []
        for responses, path in beam:
            try:
                d0 = Duel(cards, setup, '', list(responses))
            except Exception:
                continue
            if ftk_ok(d0):
                return {'ok': True, 'hit_ftk': True, 'solution': [{'step': i, 'action': a} for i, a in enumerate(path)],
                        'best_damage': start_lp - d0.lp[1], 'opponent_lp': d0.lp[1],
                        'expansions': expansions, 'elapsed': round(time.time() - t0, 2)}
            if terminal(d0):
                continue
            if d0.lp[1] < best['lp']:
                best = {'lp': d0.lp[1], 'damage': start_lp - d0.lp[1], 'path': list(path)}
            dec = d0.decision
            if dec is None:
                continue
            for i, opt in enumerate(dec.options):
                label = opt.label.lower()
                if 'end the turn' in label or label.strip() in ('no', 'cancel'):
                    continue
                try:
                    d = Duel(cards, setup, '', list(responses))
                    d.play([i])
                    expansions += 1
                except Exception:
                    continue
                child = (tuple(d.responses), path + (opt.label,))
                if ftk_ok(d):
                    return {'ok': True, 'hit_ftk': True,
                            'solution': [{'step': k, 'action': a} for k, a in enumerate(child[1])],
                            'best_damage': start_lp - d.lp[1], 'opponent_lp': d.lp[1],
                            'expansions': expansions, 'elapsed': round(time.time() - t0, 2)}
                child_score = score(d, start_lp)
                key = hashlib.md5(repr(d.responses[-6:]).encode()).hexdigest()[:12]
                if key in seen:
                    continue
                seen.add(key)
                candidates.append((child_score, child))
        candidates.sort(key=lambda x: x[0], reverse=True)
        beam = [c for _, c in candidates[:beam_width]]
    return {'ok': True, 'hit_ftk': False,
            'best_damage': best['damage'], 'opponent_lp': best['lp'],
            'best_path': [{'step': i, 'action': a} for i, a in enumerate(best['path'])],
            'expansions': expansions, 'elapsed': round(time.time() - t0, 2)}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--ydk', default=DEFAULT_YDK)
    ap.add_argument('--seed', type=int, default=1)
    ap.add_argument('--mutate', action='append', default=[])
    ap.add_argument('--setup')
    ap.add_argument('--beam', type=int, default=12)
    ap.add_argument('--depth', type=int, default=30)
    ap.add_argument('--time-limit', type=float, default=180.0)
    ap.add_argument('--json', action='store_true')
    a = ap.parse_args()
    if a.setup:
        setup = json.loads(Path(a.setup).read_text())
    else:
        deck = probe.read_ydk(a.ydk)
        if a.mutate:
            deck = ds.apply_mutations(deck, a.mutate)
        setup = ds.build_setup(deck, a.seed)
    r = search(setup, a.beam, a.depth, a.time_limit)
    r['seed'] = a.seed
    r['hand'] = setup.get('p1', {}).get('hand', [])
    if a.json:
        print(json.dumps(r, ensure_ascii=False, indent=2))
    else:
        print(f"FTK={'达成' if r.get('hit_ftk') else '未达成'}  最佳伤害 {r.get('best_damage')} (LP {r.get('opponent_lp')})")
        print(f"扩展 {r.get('expansions')} 节点, {r.get('elapsed')}s")
        for s in (r.get('solution') or r.get('best_path') or [])[:40]:
            print(f"  {s['step']:2d} {s['action'][:75]}")


if __name__ == '__main__':
    main()
