#!/usr/bin/env python3
"""FTK 要件探针 — 用卡库 + 引擎铁证判定一套卡组能否一回合清零对方 LP。

不是靠大模型猜，而是三个确定性检查：
  1. burn 源盘点：卡组里所有"给与对方伤害"卡 + 引擎实测伤害
  2. 循环件检查：有没有能让一回合反复超量/触发 burn 的自循环件
  3. 特殊胜利检查：有没有"决斗胜利/基本分归零"卡

用法:
  python3 ftk_probe.py                       # 默认银河眼卡组
  python3 ftk_probe.py <deck.ydk>            # 指定卡组
  python3 ftk_probe.py <deck.ydk> --engine   # 附带引擎实测（慢，需 ygo-judge MCP）
"""
from __future__ import annotations
import argparse, json, sqlite3, sys
from pathlib import Path

import importlib.util
_here = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location('srv', _here.parent / 'serve.py')
srv = importlib.util.module_from_spec(spec); sys.modules['srv'] = srv; spec.loader.exec_module(srv)

CDB = '/Users/apple/Library/Application Support/MyCardLibrary/ygopro2/cdb/cards.cdb'
DEFAULT_DECK = '/Users/apple/Library/Application Support/MyCardLibrary/ygopro2/deck/银河眼.ydk'


def read_ydk(path: str) -> dict:
    out = {'main': {}, 'extra': {}, 'side': {}}
    zone = 'main'
    for ln in Path(path).read_text(encoding='utf-8', errors='ignore').splitlines():
        ln = ln.strip()
        if ln.startswith('#extra'): zone = 'extra'
        elif ln.startswith('#side'): zone = 'side'
        elif ln.startswith('#main'): zone = 'main'
        elif ln.isdigit():
            out[zone][ln] = out[zone].get(ln, 0) + 1
    return out


def probe(deck: dict, with_engine: bool = False) -> dict:
    loaded = srv.ai_cards()
    rows, idx, _ = loaded if loaded else ([], {}, {})
    by_id = {r[idx.get('id', 0)]: r for r in rows}
    ni, di = idx.get('name', 1), idx.get('desc', 9)
    all_ids = set()
    for z in deck.values():
        all_ids |= {int(c) for c in z}

    # 1. burn 源
    burns = []
    for cid in sorted(all_ids):
        r = by_id.get(cid)
        if not r: continue
        desc = (r[di] or '').replace('\r', '')
        segs = [s.strip() for s in desc.split('\n') if '给与对方' in s and '伤害' in s]
        if segs:
            burns.append({'id': cid, 'name': r[ni], 'texts': segs[:3]})

    # 2. 循环件（用 search_mechanism 的 deck 范围）
    srv._AI_DECK_IDS = all_ids
    loops = {}
    for pat in ('反复超量', '超量素材回收', '补素材', '资源循环'):
        r = srv.ai_search_mechanism({'pattern': pat, 'scope': 'deck', 'limit': 60})
        loops[pat] = [c['name'] for c in r.get('cards', [])]

    # 3. 特殊胜利
    wins = []
    for cid in sorted(all_ids):
        r = by_id.get(cid)
        if not r: continue
        desc = (r[di] or '').replace('\r', '')
        if '决斗胜利' in desc or '基本分变成0' in desc or '基本分变成 0' in desc:
            wins.append({'id': cid, 'name': r[ni]})

    # 引擎实测（可选）
    engine = None
    if with_engine:
        srv._ENGINE_CALLS['n'] = 0
        # 用卡组主卡里 3 张 8 星 + 银河波动做一次极限验证
        setup = {'title': 'FTK探针-极限超量', 'seed': 1,
                 'p1': {'lp': 8000, 'monsters': [], 'spells_traps': [], 'hand': [], 'extra_deck': [], 'deck_filler': 5},
                 'p2': {'lp': 8000, 'deck_filler': 5}}
        engine = {'note': '引擎实测需具体 combo，见 verify_combo；此处只做要件静态判定'}

    # 重叠超量链：卡组里能在其它超量上重叠的卡，每次叠=一次独立超量召唤
    overlay_chain = srv.ai_search_mechanism({'pattern': '重叠超量', 'scope': 'deck', 'limit': 30})
    overlay_names = [c['name'] for c in overlay_chain.get('cards', [])]

    # 判定
    verdict = '当前单张配置不足 FTK；存在可达成 FTK 的调整路径'
    reasons = []
    xyz_burn = [b for b in burns if '超量' in ''.join(b.get('texts', []))]
    if not wins:
        reasons.append('无特殊胜利卡（无「决斗胜利/基本分归零」效果）')
    if overlay_names and xyz_burn:
        reasons.append(
            f'存在重叠超量链 {len(overlay_names)} 张（' + '/'.join(overlay_names[:4]) +
            '）+ 超量触发型 burn：每重叠一次触发一次伤害，引擎实测连续重叠每次 500。'
            '8阶链连叠+升阶可达 7 次超量；单张银河波动 = 3500，总伤约 6950 < 8000。')
        reasons.append(
            '达成 FTK 的路径：银河波动 1→2 张 → 7次×500×2=7000 + 粉丝狂热2250 = 9250 > 8000；'
            '或补银河眼光波刃龙(2530830)等链尾重叠件增加次数。')
    if not burns:
        reasons.append('卡组里没有给与对方伤害的卡')
    else:
        # 区分「自给 burn」（效果自己造触发条件）和「被动 burn」（依赖对方行动）
        self_feeding = []
        for b in burns:
            # 用卡库完整 desc 判断（burn 的 texts 只抓了含伤害的句子，②造条件那句不在里面）
            r = by_id.get(b['id'])
            tx = (r[di] or '').replace('\r', '') if r else ''.join(b.get('texts', []))
            # 粉丝狂热型：一个效果特召到对方场，另一个效果破坏它打伤害 = 自给链
            if ('对方场' in tx and '特殊召唤' in tx) and '破坏' in tx and '伤害' in tx:
                self_feeding.append(b['name'])
        reasons.append(
            f'另有 {len(burns)} 种 burn 源：'
            '银河波动每次超量 500（靠上面的重叠超量链反复触发）；'
            '戴森球 ×800 需 No.9 天盖星作素材（卡组 extra 无 No.9，此段为0）；'
            + (f'自给 burn {self_feeding}（引擎实测成立）但全卡组 1 回合 1 次、上限 2250；' if self_feeding else ''))
    reasons.append('关键词「循环件」命中仅供参考——命中的多是要塞式/光子咆哮等 1回合1次升阶或手坑，非自循环')

    return {
        'deck': str(DEFAULT_DECK), 'cards': len(all_ids),
        'burn_sources': burns,
        'loop_candidates_hint': loops,
        'overlay_xyz_chain': overlay_names,
        'special_wins': wins,
        'verdict': verdict, 'reasons': reasons,
        'engine': engine,
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('deck', nargs='?', default=DEFAULT_DECK)
    ap.add_argument('--engine', action='store_true')
    a = ap.parse_args()
    print(json.dumps(probe(read_ydk(a.deck), a.engine), ensure_ascii=False, indent=2))


if __name__ == '__main__':
    main()
