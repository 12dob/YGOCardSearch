#!/usr/bin/env python3
"""卡组级 FTK 验证桥接：读 ydk → 真实起手开局 → solver 驱动 → 引擎判定。

比手工摆局面真实：从卡组按 seed 抽起手，额外卡组/主卡组都是真实构成。
支持声明式卡组改动（--mutate），验证"加第2张波动"这类方案是否真能 FTK。

用法:
  python3 deck_sim.py                                  # 银河眼默认卡组，seed 1 起手
  python3 deck_sim.py --seed 5                          # 换起手
  python3 deck_sim.py --mutate +77098449:1              # 加第2张银河波动
  python3 deck_sim.py --mutate +77098449:1,-光子跳跃者:1 # 加波动/删卡
  python3 deck_sim.py --mode board                      # board=摆固定局面(旧方式)
  python3 deck_sim.py --json
"""
from __future__ import annotations
import argparse, importlib.util, json, random, re, sys
from pathlib import Path

_here = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location('srv', _here.parent / 'serve.py')
srv = importlib.util.module_from_spec(spec); sys.modules['srv'] = srv; spec.loader.exec_module(srv)
spec2 = importlib.util.spec_from_file_location('probe', _here / 'ftk_probe.py')
probe = importlib.util.module_from_spec(spec2); sys.modules['probe'] = probe; spec2.loader.exec_module(probe)

DEFAULT_YDK = '/Users/apple/Library/Application Support/MyCardLibrary/ygopro2/deck/银河眼.ydk'


def apply_mutations(deck: dict, mutations: list[str]) -> dict:
    """声明式改动: +id:N 加N张 / -id:N 删N张（id 用 passcode 或卡名子串）。"""
    out = {z: dict(cards) for z, cards in deck.items()}
    for mut in mutations:
        m = re.match(r'([+-])(.+?)(?::(\d+))?$', mut.strip())
        if not m:
            continue
        sign, key, cnt = m.group(1), m.group(2).strip(), int(m.group(3) or 1)
        # 解析 key → id（先当 passcode，再当卡名子串）
        cid = None
        if key.isdigit() or (key.startswith('0') and key[1:].isdigit()):
            cid = int(key)
        else:
            loaded = srv.ai_cards()
            if loaded:
                rows, idx, _ = loaded
                ni = idx.get('name', 1)
                for r in rows:
                    if key in (r[ni] or ''):
                        cid = int(r[idx.get('id', 0)]); break
        if cid is None:
            continue
        # 找到 cid 在哪个区（或默认主卡组）
        zone = next((z for z in out if str(cid) in out[z]), 'main')
        cur = out[zone].get(str(cid), 0)
        new = max(0, cur + cnt) if sign == '+' else max(0, cur - cnt)
        if new:
            out[zone][str(cid)] = new
        else:
            out[zone].pop(str(cid), None)
    return out


def deck_to_starting_hand(deck: dict, seed: int, hand_size: int = 5) -> tuple[list[str], dict]:
    """按 seed 从主卡组抽起手（模拟洗牌），返回 (起手id列表, 剩余deck)。"""
    main = []
    for cid, cnt in deck.get('main', {}).items():
        main.extend([str(int(cid))] * int(cnt))
    rng = random.Random(seed)
    rng.shuffle(main)
    hand = main[:hand_size]
    rest = {}
    for cid in main[hand_size:]:
        rest[cid] = rest.get(cid, 0) + 1
    return hand, rest


def build_setup(deck: dict, seed: int) -> dict:
    hand, rest = deck_to_starting_hand(deck, seed)
    extra = []
    for cid, cnt in deck.get('extra', {}).items():
        extra.extend([str(int(cid))] * int(cnt))
    return {
        'title': f'卡组起手 seed={seed} 手{len(hand)}张',
        'seed': seed,
        'p1': {'lp': 8000, 'hand': hand, 'deck': [cid for cid, n in rest.items() for _ in range(n)],
               'extra_deck': extra, 'monsters': [], 'spells_traps': []},
        'p2': {'lp': 8000, 'deck_filler': 20},
    }


def run(setup: dict, max_steps: int) -> dict:
    # 直接用 serve 的 solver 逻辑（复制其核心，避免改 serve）
    first = srv._mcp_call('start_duel', {'setup': srv._normalize_setup(setup)})
    m = re.search(r'Started duel ([0-9a-f]+)', first)
    if not m:
        return {'ok': False, 'error': 'no duel id', 'log': first[-500:]}
    did = m.group(1)
    parts = [first]
    def dlg():
        return parts[-1].rsplit('Decision for P1:', 1)[-1] if 'Decision for P1:' in parts[-1] else ''
    def rank(t):
        t = t.lower()
        if 'extra deck' in t and 'special summon' in t: return 0
        if 'activate' in t and 'effect' in t or t.strip() == 'yes': return 5
        if 'normal summon' in t: return 8
        if 'set ' in t: return 9
        if 'select' in t and 'material' in t: return 1
        if 'tribute' in t or 'release' in t or 'offer' in t: return 6  # 仪式解放
        if 'monster zone' in t: return 20
        if 'face-up attack' in t: return 21
        if 'end the turn' in t or t.strip() == 'no': return 90
        return 50
    for i in range(max_steps):
        opts = [(int(n), t) for n, t in re.findall(r'\[(\d+)\]\s+([^\n]+)', dlg())]
        if not opts: break
        opts.sort(key=lambda x: (rank(x[1]), x[0]))
        if rank(opts[0][1]) >= 90: break
        try:
            parts.append(srv._mcp_call('choose', {'duel_id': did, 'choices': [opts[0][0]]}))
        except Exception as e:
            break
    full = '\n'.join(parts)
    dmg = re.findall(r'P2 takes (\d+) damage \(LP (-?\d+)\)', full)
    return {'ok': True, 'duel_id': did, 'steps': len(parts) - 1,
            'damage_events': len(dmg), 'total_damage': sum(int(d) for d, _ in dmg),
            'opponent_lp': int(dmg[-1][1]) if dmg else 8000,
            'ftk': bool(dmg and int(dmg[-1][1]) <= 0)}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--ydk', default=DEFAULT_YDK)
    ap.add_argument('--seed', type=int, default=1)
    ap.add_argument('--mutate', action='append', default=[])
    ap.add_argument('--hand-size', type=int, default=5)
    ap.add_argument('--max-steps', type=int, default=30)
    ap.add_argument('--json', action='store_true')
    a = ap.parse_args()
    deck = probe.read_ydk(a.ydk)
    if a.mutate:
        deck = apply_mutations(deck, a.mutate)
    setup = build_setup(deck, a.seed)
    r = run(setup, a.max_steps)
    r['deck'] = {'main': sum(deck.get('main', {}).values()), 'extra': sum(deck.get('extra', {}).values()),
                 'mutations': a.mutate, 'seed': a.seed, 'hand': setup['p1']['hand']}
    if a.json:
        print(json.dumps(r, ensure_ascii=False, indent=2))
    else:
        print(f"seed={a.seed} 起手={','.join(setup['p1']['hand'][:5])}")
        print(f"伤害 {r['total_damage']} / {r['damage_events']}次, 对方LP {r['opponent_lp']}, FTK={r['ftk']}")
        if r.get('error'): print('错误:', r['error'])


if __name__ == '__main__':
    main()
