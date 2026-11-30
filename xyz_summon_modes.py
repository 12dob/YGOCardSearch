#!/usr/bin/env python3
"""从 ygo-judge 的 CardScripts 提取额外怪兽的「召唤方式」结构化表。

对每张额外怪兽输出：正规召唤(阶级×素材数) / 能否重叠召唤 / 重叠条件线索。
用途：喂给大模型，让它推理 FTK 链时正确判断「这张卡怎么出场」——
例如戴森球无 altfilter（只能3只10星正规出），不能当重叠链一环。

用法: python3 xyz_summon_modes.py <deck.ydk> [--json]
"""
from __future__ import annotations
import argparse, importlib.util, json, re, sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
SCRIPTS = Path('/Users/apple/.pi/agent/git/github.com/lukaznj/ygo-judge/vendor/CardScripts')


def load_probe():
    sp = importlib.util.spec_from_file_location('probe', HERE / 'ftk_probe.py')
    m = importlib.util.module_from_spec(sp); sys.modules['probe'] = m; sp.loader.exec_module(m)
    return m


def split_args(s: str) -> list[str]:
    """按顶层逗号分割（忽略嵌套括号内的逗号）。"""
    args, depth, cur, instr = [], 0, '', False
    for ch in s:
        if ch == '"':
            instr = not instr
        if ch == '(' and not instr:
            depth += 1
        elif ch == ')' and not instr:
            depth -= 1
        if ch == ',' and depth == 0 and not instr:
            args.append(cur.strip()); cur = ''
        else:
            cur += ch
    if cur.strip():
        args.append(cur.strip())
    return args


def find_script(cid: int) -> Path | None:
    for folder in ('official', ''):
        p = SCRIPTS / folder / f'c{cid}.lua'
        if p.is_file():
            return p
    return None


def extract_mode(cid: int) -> dict:
    p = find_script(cid)
    if not p:
        return {'id': cid, 'error': 'no script'}
    src = p.read_text(encoding='utf-8', errors='ignore')
    out = {'id': cid}
    i = src.find('Xyz.AddProcedure(')
    if i < 0:
        out['can_overlay'] = False
        return out
    start = src.find('(', i) + 1
    depth, end = 0, start
    while end < len(src):
        if src[end] == '(': depth += 1
        elif src[end] == ')':
            if depth == 0: break
            depth -= 1
        end += 1
    args = split_args(src[start:end])
    # args: [c, filter, level, min, altfilter?, ...]
    if len(args) >= 4:
        lv = re.match(r'\d+', args[2]); mn = re.match(r'\d+', args[3])
        out['level'] = int(lv.group()) if lv else None
        out['min_materials'] = int(mn.group()) if mn else None
        out['can_overlay'] = len(args) >= 5 and args[4] not in ('nil', 'false', '')
    else:
        out['can_overlay'] = False
    # 重叠条件线索
    ov = re.search(r'function s\.(?:ovfilter|altmatfilter)\([^)]*\)\s*(.*?)\n\s*end', src, re.S)
    if not ov and out.get('can_overlay') and len(args) >= 5 and args[4].startswith('function'):
        ov = re.search(r'function\(c\)\s*return\s*(.*?)\s*end', args[4])
    if ov:
        body = ov.group(1); clues = []
        if re.search(r'GetOverlayCount\(\)>=\s*(\d+)', body):
            clues.append('素材≥' + re.search(r'GetOverlayCount\(\)>=\s*(\d+)', body).group(1))
        if 'IsRank(' in body:
            clues.append('阶级' + re.findall(r'IsRank\(([^)]*)\)', body)[0])
        if 'ATTRIBUTE_DARK' in body: clues.append('暗属性')
        if 'IsSetCard' in body: clues.append('特定字段')
        out['overlay_condition'] = '/'.join(clues) or '见效果文本'
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('ydk')
    ap.add_argument('--json', action='store_true')
    a = ap.parse_args()
    probe = load_probe()
    deck = probe.read_ydk(a.ydk)
    extra = [int(x) for x in deck.get('extra', {})]
    rows = [extract_mode(cid) for cid in dict.fromkeys(extra)]
    if a.json:
        print(json.dumps(rows, ensure_ascii=False, indent=2))
    else:
        print('卡组额外怪兽召唤方式：')
        for r in rows:
            if r.get('error'):
                print(f"  {r['id']}: {r['error']}"); continue
            mode = f"重叠({r.get('overlay_condition','?')})" if r.get('can_overlay') else '只能正规召唤'
            print(f"  {r['id']}: {r.get('level')}阶×{r.get('min_materials')}素材 | {mode}")


if __name__ == '__main__':
    main()
