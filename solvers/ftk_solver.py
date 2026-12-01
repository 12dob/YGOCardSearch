#!/usr/bin/env python3
"""FTK 复现求解器 — 用真实 EDOPro 引擎驱动连续超量/展开，验证能否一回合清零。

核心：调用 serve.py 的 ygo-judge MCP 客户端（_mcp_call），累积每步增量日志，
用一个健壮的决策状态机把从 start_duel 到终局的操作自动跑完。

用法:
  python3 ftk_solver.py                       # 默认银河眼重叠超量 FTK 局面
  python3 ftk_solver.py --setup setup.json    # 自定义局面
  python3 ftk_solver.py --strategy overlap    # 策略：overlap(连续重叠超量) / aggressive(全发动)
  python3 ftk_solver.py --max-steps 30 --json # 输出结构 JSON

依赖: ygo-judge MCP server (127.0.0.1:8765) + serve.py 的 _mcp_call。
"""
from __future__ import annotations
import argparse, importlib.util, json, re, sys
from pathlib import Path

_here = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location('srv', _here.parent / 'serve.py')
srv = importlib.util.module_from_spec(spec); sys.modules['srv'] = srv; spec.loader.exec_module(srv)

DEFAULT_SETUP = {
    'title': '银河眼重叠超量 FTK', 'seed': 1,
    'p1': {'lp': 8000,
           'monsters': [{'card': '39030163', 'zone': 1, 'position': 'attack',
                         'materials': ['89631139', '89631139', '89631139']}],
           'spells_traps': [{'card': '77098449', 'zone': 1, 'face_up': True}],
           'hand': [], 'extra_deck': ['92517928', '28331069', '39030163', '92517928', '28331069'],
           'deck_filler': 5},
    'p2': {'lp': 8000, 'deck_filler': 5},
}

# 决策关键词 → 优先级（数字越小越优先选）
def rank_option(text: str, strategy: str) -> int:
    t = text.lower()
    if 'end the turn' in t or t.strip() == 'no' or 'cancel' in t:
        return 90
    if strategy == 'overlap':
        # 连续重叠超量优先：Extra Deck 的特殊召唤 > 发动 > 其它
        if 'extra deck' in t and 'special summon' in t: return 0
        if t.strip() == 'yes' or 'activate' in t: return 5
        if 'special summon' in t: return 10
        if 'select' in t and 'material' in t: return 1
        if 'monster zone' in t: return 20
        return 50
    if strategy == 'overlap-strict':
        # 只做 Extra Deck 重叠超量 + 必要的选择；跳过其它发动(避免光子咆哮特召效果断链)
        if 'extra deck' in t and 'special summon' in t: return 0
        if 'select' in t and 'material' in t: return 1
        if 'monster zone' in t: return 20
        if 'face-up attack' in t or 'face-up defence' in t: return 21
        if 'activate' in t or t.strip() in ('yes', 'no'): return 80  # 跳过非必要发动
        return 50
    # aggressive：能发动/召唤的都先做
    if 'special summon' in t or 'activate' in t or t.strip() == 'yes': return 0
    if 'select' in t: return 10
    if 'monster zone' in t or 'face-up attack' in t: return 20
    return 50


def last_decision(full: str) -> str:
    # 引擎每次增量以 "Decision for P1:" 结尾给出当前决策；取最后一个
    return full.rsplit('Decision for P1:', 1)[-1] if 'Decision for P1:' in full else ''


def solve(setup: dict, strategy: str = 'overlap', max_steps: int = 30) -> dict:
    try:
        first = srv._mcp_call('start_duel', {'setup': srv._normalize_setup(setup)})
    except Exception as e:
        return {'ok': False, 'error': f'start_duel 失败: {e}'}
    m = re.search(r'Started duel ([0-9a-f]+)', first)
    if not m:
        return {'ok': False, 'error': '未拿到 duel id', 'log': first[-1000:]}
    did = m.group(1)
    parts = [first]
    steps = []
    for i in range(max_steps):
        cur = last_decision(parts[-1])
        opts = [(int(n), t) for n, t in re.findall(r'\[(\d+)\]\s+([^\n]+)', cur)]
        if not opts:
            break
        opts.sort(key=lambda x: (rank_option(x[1], strategy), x[0]))
        choice = opts[0][0]
        if rank_option(opts[0][1], strategy) >= 90:
            steps.append({'step': i, 'choice': choice, 'text': opts[0][1], 'stop': True})
            break
        try:
            nxt = srv._mcp_call('choose', {'duel_id': did, 'choices': [choice]})
        except Exception as e:
            steps.append({'step': i, 'error': str(e)[:120]})
            break
        parts.append(nxt)
        steps.append({'step': i, 'choice': choice, 'text': opts[0][1][:60]})
        if 'winner' in nxt.lower() or 'duel ended' in nxt.lower():
            break
    full = '\n'.join(parts)
    dmg = re.findall(r'P2 takes (\d+) damage \(LP (-?\d+)\)', full)
    win = bool(re.search(r'winner|duel.*ended|P1 wins \(LP reached 0\)', full, re.I))
    srv._mcp_call  # keep referenced
    return {
        'ok': True, 'duel_id': did, 'strategy': strategy,
        'steps': len(steps), 'damage_events': [{'damage': int(d), 'lp': int(l)} for d, l in dmg],
        'total_damage': sum(int(d) for d, _ in dmg),
        'opponent_lp': int(dmg[-1][1]) if dmg else 8000,
        'ftk': bool(dmg and int(dmg[-1][1]) <= 0), 'win': win,
        'detail': steps,
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--setup', help='局面 JSON 文件')
    ap.add_argument('--strategy', default='overlap', choices=['overlap', 'overlap-strict', 'aggressive'])
    ap.add_argument('--max-steps', type=int, default=30)
    ap.add_argument('--json', action='store_true')
    a = ap.parse_args()
    setup = json.loads(Path(a.setup).read_text()) if a.setup else DEFAULT_SETUP
    r = solve(setup, a.strategy, a.max_steps)
    if a.json:
        print(json.dumps(r, ensure_ascii=False, indent=2))
    else:
        print(f"duel={r.get('duel_id')} strategy={r.get('strategy')} steps={r.get('steps')}")
        print(f"伤害事件 {len(r.get('damage_events', []))} 次，合计 {r.get('total_damage', 0)}，对方 LP {r.get('opponent_lp', 8000)}")
        print(f"FTK={'达成' if r.get('ftk') else '未达成'}  win={r.get('win')}")
        if r.get('error'): print('错误:', r['error'])


if __name__ == '__main__':
    main()
