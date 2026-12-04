#!/usr/bin/env python3
"""
YGOCardSearch — 本地服务
================================================================
  python3 serve.py                 # http://127.0.0.1:8777
  python3 serve.py --port 9000 --open

路由:
  /                 → index.html
  /web/*            → 前端静态资源
  /data/*           → 检索索引 (json 自动 gzip)
  /img/<id>.jpg     → 直接映射到 YGOPro2 的 picture/card 目录（不拷贝）
"""
from __future__ import annotations

import argparse
import gzip
import importlib.util
import http.client
import io
import json
import mimetypes
import os
import re
import socket
import subprocess
import sys
import threading
import time
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote, urlparse
from urllib import request as urlrequest
from urllib.error import HTTPError, URLError

HERE = Path(os.environ.get("YGO_HOME") or Path(__file__).resolve().parent).expanduser()
DEFAULT_ROOT = Path.home() / "Library/Application Support/MyCardLibrary/ygopro2"
DEFAULT_PICS = DEFAULT_ROOT / "picture/card"
DEFAULT_DECK = DEFAULT_ROOT / "deck"
DECK_CFG = HERE / "deckpath.json"
PATHS_CFG = HERE / "paths.json"   # 配置引导：卡库 cdb / 卡图目录 / 卡组目录

def _saved_cdb():
    """配置引导读取已保存的 cdb 路径，缺省为默认位置。"""
    if PATHS_CFG.is_file():
        try:
            p = json.loads(PATHS_CFG.read_text(encoding="utf-8")).get("cdb")
            if p: return p
        except Exception:
            pass
    return str(DEFAULT_ROOT / "cdb/cards.cdb")

IMG_RE = re.compile(r"^/img/(\d{1,12})\.(jpg|jpeg|png|webp)$", re.I)

# ---------------------------------------------------------------- 大模型分析
AI_CFG_PATH = HERE / "ai_config.json"
_AI_CARDS = None          # (rows, idx, meta) 懒加载
_AI_LOCK = threading.Lock()
AI_LOG = HERE / "data" / "ai.log"
AI_TASKS: dict = {}       # task_id -> {status, start, step, tools, content, error, trace, usage}
AI_TASK_TTL = 3600        # 完成后保留 1 小时


def ai_log(msg: str) -> None:
    """每次分析的可诊断日志（长请求挂了也能查）"""
    try:
        AI_LOG.parent.mkdir(parents=True, exist_ok=True)
        with AI_LOG.open("a", encoding="utf-8") as f:
            f.write(f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] {msg}\n")
    except Exception:
        pass


def ai_gc_tasks() -> None:
    now = time.time()
    for tid in list(AI_TASKS):
        t = AI_TASKS[tid]
        if t.get("status") in ("done", "error") and now - t.get("end", now) > AI_TASK_TTL:
            AI_TASKS.pop(tid, None)

ATTR_NAMES = {1: '地', 2: '水', 4: '炎', 8: '风', 16: '光', 32: '暗', 64: '神'}
RACE_NAMES = {
    1: '战士', 2: '魔法师', 4: '天使', 8: '恶魔', 16: '不死', 32: '机械',
    64: '水族', 128: '炎族', 256: '岩石', 512: '鸟兽', 1024: '植物',
    2048: '昆虫', 4096: '雷', 8192: '龙', 16384: '兽', 32768: '兽战士',
    65536: '恐龙', 131072: '鱼', 262144: '海龙', 524288: '爬虫类',
    1048576: '念动力', 2097152: '幻神兽', 4194304: '创造神',
    8388608: '幻龙', 16777216: '电子界', 33554432: '幻想魔',
}
TYPE_BITS = [
    (0x1, '怪兽'), (0x2, '魔法'), (0x4, '陷阱'), (0x10, '通常'), (0x20, '效果'),
    (0x40, '融合'), (0x80, '仪式'), (0x200, '灵魂'), (0x400, '同盟'),
    (0x800, '二重'), (0x1000, '调整'), (0x2000, '同调'), (0x200000, '反转'),
    (0x800000, '超量'), (0x1000000, '灵摆'), (0x4000000, '连接'),
    (0x10000, '速攻'), (0x20000, '永续'), (0x40000, '装备'), (0x80000, '场地'),
    (0x100000, '反击'),
]


def ai_load_config() -> dict:
    try:
        if AI_CFG_PATH.is_file():
            return json.loads(AI_CFG_PATH.read_text(encoding='utf-8'))
    except Exception:
        pass
    return {}


def ai_save_config(cfg: dict) -> None:
    AI_CFG_PATH.write_text(json.dumps(cfg, ensure_ascii=False, indent=2), encoding='utf-8')


def ai_cards():
    """懒加载卡库：返回 (rows, idx, meta)"""
    global _AI_CARDS
    if _AI_CARDS is not None:
        return _AI_CARDS
    with _AI_LOCK:
        if _AI_CARDS is not None:
            return _AI_CARDS
        p = HERE / 'data' / 'cards.json'
        if not p.is_file():
            return None
        raw = json.loads(p.read_text(encoding='utf-8'))
        meta = raw.get('meta') or {}
        cols = meta.get('cols') or []
        idx = {c: i for i, c in enumerate(cols)}
        _AI_CARDS = (raw.get('rows') or [], idx, meta)
    return _AI_CARDS


def ai_type_text(t: int) -> str:
    parts = [label for bit, label in TYPE_BITS if t & bit]
    return '/'.join(parts) if parts else '?'


def ai_card_brief(r, idx, full: bool = False) -> dict:
    """给模型的精简卡信息（省 token）"""
    g = lambda k, d='': r[idx[k]] if k in idx else d
    t = int(g('type', 0) or 0)
    race = int(g('race', 0) or 0)
    attr = int(g('attr', 0) or 0)
    out = {
        'id': g('id'),
        'name': g('name'),
        'type': ai_type_text(t),
    }
    if t & 0x1:
        races = [n for b, n in RACE_NAMES.items() if race & b]
        attrs = [n for b, n in ATTR_NAMES.items() if attr & b]
        out.update({'race': '/'.join(races), 'attr': '/'.join(attrs),
                    'level': g('level'), 'atk': g('atk'), 'def': g('dfn')})
        sc = g('scale', 0)
        if sc:
            out['scale'] = sc
    desc = g('desc', '') or ''
    if desc:
        # full=True 时给完整效果——构造 FTK 链时后半段（如残光龙②的素材回收）常是关键，
        # 截断到 400 字曾把这类关键句切掉，导致模型误判。列表类查询仍截断省 context。
        out['text'] = desc if full or len(desc) <= 400 else desc[:400] + '…'
    ser = g('series', []) or []
    if ser:
        out['series'] = ser
    cats = g('cats', []) or []
    if cats:
        out['cats'] = cats
    return out


def ai_search_cards(args: dict) -> dict:
    """卡库查询工具：支持名称/文本/字段/效果分类/星级/种族/属性/卡种/数量上限"""
    loaded = ai_cards()
    if not loaded:
        return {'error': '卡库未加载（data/cards.json 缺失）'}
    rows, idx, meta = loaded
    q = (args.get('query') or '').strip()
    series = (args.get('series') or '').strip()
    cat = (args.get('cat') or '').strip()
    kind = (args.get('kind') or '').strip()
    level = args.get('level')
    race = (args.get('race') or '').strip()
    attr = (args.get('attr') or '').strip()
    name = (args.get('name') or '').strip()
    limit = min(int(args.get('limit') or 30), 80)

    ki = idx.get('name', 1)
    di = idx.get('desc', 9)
    ti = idx.get('type', 2)
    li = idx.get('level', 5)
    ri = idx.get('race', 7)
    ai = idx.get('attr', 8)
    si = idx.get('series', 12)
    ci = idx.get('cats', 13)

    race_bits = 0
    if race:
        for b, n in RACE_NAMES.items():
            if race in n or n in race:
                race_bits |= b
    attr_bits = 0
    if attr:
        for b, n in ATTR_NAMES.items():
            if attr in n or n in attr:
                attr_bits |= b

    out = []
    for r in rows:
        if name and name not in (r[ki] or ''):
            continue
        if q:
            hay = (r[ki] or '') + '\n' + (r[di] or '')
            if q not in hay:
                continue
        if series:
            sers = r[si] or []
            if not any(series in (s or '') for s in sers):
                continue
        if cat:
            cs = r[ci] or []
            if not any(cat in (c or '') for c in cs):
                continue
        if kind:
            t = int(r[ti] or 0)
            kmap = {'怪兽': 0x1, '魔法': 0x2, '陷阱': 0x4,
                    '融合': 0x40, '同调': 0x2000, '超量': 0x800000,
                    '连接': 0x4000000, '灵摆': 0x1000000, '仪式': 0x80}
            if kmap.get(kind) and not (t & kmap[kind]):
                continue
        if level is not None and level != '':
            try:
                lv = int(r[li] or 0)
                lv = lv // 1000000 if lv > 100 else lv
                if lv != int(level):
                    continue
            except (TypeError, ValueError):
                continue
        if race_bits and not (int(r[ri] or 0) & race_bits):
            continue
        if attr_bits and not (int(r[ai] or 0) & attr_bits):
            continue
        out.append(ai_card_brief(r, idx))
        if len(out) >= limit:
            break
    if not out:
        return {'count': 0, 'cards': [],
                'note': '卡库里没有匹配这些条件的卡。这不代表卡不存在——请换关键词/放宽条件再查，不要据此断言「仅此一张」或「没有同类卡」。'}
    return {'count': len(out), 'cards': out,
            'note': '结果已截断' if len(out) >= limit else ''}


_AI_INDEX = None


def ai_build_index():
    """字段/效果分类 → 卡列表 的反向索引（只建一次）"""
    global _AI_INDEX
    if _AI_INDEX is not None:
        return _AI_INDEX
    loaded = ai_cards()
    if not loaded:
        return None
    rows, idx, _meta = loaded
    si, ci = idx.get('series', 12), idx.get('cats', 13)
    by_series, by_cat = {}, {}
    for r in rows:
        for s in (r[si] or []):
            by_series.setdefault(s, []).append(r)
        for c in (r[ci] or []):
            by_cat.setdefault(c, []).append(r)
    _AI_INDEX = (by_series, by_cat)
    return _AI_INDEX


def ai_get_card(args: dict) -> dict:
    """按卡片 id 精确取一张卡的完整信息"""
    loaded = ai_cards()
    if not loaded:
        return {'error': '卡库未加载'}
    rows, idx, _meta = loaded
    idi = idx.get('id', 0)
    want = str(args.get('id') or '').strip()
    if not want:
        return {'error': '缺少 id'}
    for r in rows:
        if str(r[idi]) == want:
            return {'card': ai_card_brief(r, idx, full=True), 'count': 1}
    return {'error': f'找不到卡片 id={want}', 'count': 0}


def ai_deck_brief(args: dict) -> dict:
    """一次返回当前卡组全部唯一卡片的精简信息（id/名/类型/种族/属性/等级/攻守/效果原文）。
    用于第 0 步通读卡组——一次调用替代逐张 get_card，省时省 token。"""
    global _AI_DECK_IDS
    loaded = ai_cards()
    if not loaded:
        return {'error': '卡库未加载'}
    rows, idx, _meta = loaded
    idi = idx.get('id', 0)
    if not _AI_DECK_IDS:
        return {'error': '尚未加载卡组清单（先调用 analyze 或确认 deck 已设置）', 'count': 0}
    out = []
    for r in rows:
        if str(r[idi]) in {str(x) for x in _AI_DECK_IDS}:
            out.append(ai_card_brief(r, idx, full=True))
    return {'cards': out, 'count': len(out)}


def ai_expand_related(args: dict) -> dict:
    """从给定卡出发，按 字段/效果分类 做确定性 BFS 扩展（有限层/量，避免爆上下文）"""
    ix = ai_build_index()
    loaded = ai_cards()
    if not ix or not loaded:
        return {'error': '卡库未加载'}
    rows, idx, _meta = loaded
    by_series, by_cat = ix
    idi, ni = idx.get('id', 0), idx.get('name', 1)
    si, ci = idx.get('series', 12), idx.get('cats', 13)
    by_id = {r[idi]: r for r in rows}

    ids = args.get('ids') or []
    depth = max(1, min(int(args.get('depth') or 1), 3))
    per = max(1, min(int(args.get('per') or 5), 15))
    cap = max(5, min(int(args.get('cap') or 60), 120))
    mode = (args.get('by') or 'both').strip()   # series | cat | both

    seen = set()
    frontier = []
    for cid in ids:
        try:
            cid = int(cid)
        except (TypeError, ValueError):
            continue
        r = by_id.get(cid)
        if r and r[idi] not in seen:
            seen.add(r[idi])
            frontier.append(r)

    out = []
    for _d in range(depth):
        nxt = []
        for r in frontier:
            buckets = []
            if mode in ('series', 'both'):
                buckets += [by_series.get(s, []) for s in (r[si] or [])]
            if mode in ('cat', 'both'):
                buckets += [by_cat.get(c, []) for c in (r[ci] or [])]
            got = 0
            for bucket in buckets:
                for rr in bucket:
                    if got >= per or len(out) >= cap:
                        break
                    if rr[idi] in seen:
                        continue
                    seen.add(rr[idi])
                    nxt.append(rr)
                    out.append({
                        'id': rr[idi], 'name': rr[ni],
                        'series': rr[si] or [], 'cats': rr[ci] or [],
                        'level': rr[idx.get('level', 5)],
                        'type_bits': rr[idx.get('type', 2)],
                    })
                    got += 1
                if got >= per or len(out) >= cap:
                    break
            if len(out) >= cap:
                break
        frontier = nxt
        if not frontier or len(out) >= cap:
            break
    return {'count': len(out), 'cards': out,
            'truncated': len(out) >= cap}


# 当前分析任务的卡组 id 集合（search_mechanism scope=deck 时用），ai_analyze 开头设置
_AI_DECK_IDS: set = set()

# 机制模式 → 效果文本命中条件（每组内为「与」）：找能让 FTK 链路反复运转的组件
_MECHANISM_PATTERNS = {
    '重叠超量': [('上面重叠', ''), ('超量', '超量|阶级')],
    '超量素材回收': [('超量素材', ''), ('', '回到|回到场上|特殊召唤|取除|重叠')],
    '反复超量': [('超量召唤', ''), ('特殊召唤|从墓地|除外区|手卡', '超量|素材|召唤')],
    '补素材': [('超量素材', ''), ('作为超量素材|重叠|特殊召唤|加入', '')],
    '额外特召': [('额外卡组', ''), ('特殊召唤', '')],
    '堆墓循环': [('送去墓地', ''), ('从墓地|除外区|特殊召唤|回到', '')],
    '资源循环': [('从墓地|除外区|墓地', ''), ('特殊召唤|加入手卡|回到', '')],
    '给与伤害': [('给与对方', ''), ('伤害', '')],
    '伤害倍增': [('伤害', ''), ('变成2倍|翻倍|2倍|加倍', '')],
    '特殊胜利': [('决斗胜利', ''), ('', '')],
    '卡组破坏': [('对方卡组', ''), ('送去墓地|除外|破坏|抽卡', '')],
    '无卡可抽': [('没有卡|无卡', ''), ('抽卡|决斗胜利|基本分', '')],
    '连接召唤': [('连接', ''), ('连接召唤|特殊召唤', '')],
    '融合召唤': [('融合', ''), ('融合召唤|特殊召唤', '')],
    '同调召唤': [('同调', ''), ('同调召唤|特殊召唤', '')],
    '仪式召唤': [('仪式', ''), ('仪式召唤|特殊召唤', '')],
}


def ai_search_mechanism(args: dict) -> dict:
    """按机制模式检索能支撑 FTK 链路反复运转的卡，可限定在当前卡组内。
    shortcut: 纯效果文本模式匹配，不做语义推理；命中后由模型 get_card 精确核对。
    """
    loaded = ai_cards()
    if not loaded:
        return {'error': '卡库未加载'}
    rows, idx, _meta = loaded
    pattern = (args.get('pattern') or '').strip()
    scope = (args.get('scope') or 'deck').strip()   # deck | all
    limit = max(1, min(int(args.get('limit') or 20), 60))
    groups = _MECHANISM_PATTERNS.get(pattern)
    if not groups:
        return {'error': f'未知机制 {pattern}', 'available': list(_MECHANISM_PATTERNS)}
    idi, ni, di = idx.get('id', 0), idx.get('name', 1), idx.get('desc', 9)
    ti = idx.get('type', 2)
    deck_ids = _AI_DECK_IDS if scope == 'deck' else None
    out = []
    for r in rows:
        cid = r[idi]
        if deck_ids is not None:
            try:
                if int(cid) not in deck_ids:
                    continue
            except (TypeError, ValueError):
                continue
        desc = (r[di] or '').replace('\r', '')
        ok = True
        for ands, ors in groups:
            if ands and not re.search(ands, desc):
                ok = False
                break
            if ors and not re.search(ors, desc):
                ok = False
                break
        if not ok:
            continue
        out.append({'id': cid, 'name': r[ni], 'type': int(r[ti] or 0),
                    'text': desc[:220]})
        if len(out) >= limit:
            break
    return {'count': len(out), 'pattern': pattern, 'scope': scope,
            'cards': out, 'truncated': len(out) >= limit,
            'note': '命中为文本模式匹配，必须再用 get_card 核对效果原文与发动条件。'}


# ---------------------------------------------------------------- 引擎验证（ygo-judge MCP 客户端）
YGO_MCP_URL = os.environ.get('YGO_MCP_URL', 'http://127.0.0.1:8765/ygolocal2026/mcp')
_ENGINE_TIMEOUT = 60  # 单步 choose 的墙钟上限（秒）
_ENGINE_CALLS = {'n': 0}   # 兼容单 agent；team 模式改用 state 内的独立计数，防并发共享
_GET_CARD_SEEN = {'n': 0}  # get_card 硬预算计数：deck_brief 已给全卡组原文，超过 6 次直接拒绝，逼模型停止逐张重读


def _mcp_call(tool: str, arguments: dict, timeout: int = _ENGINE_TIMEOUT) -> str:
    """调 ygo-judge MCP 的一个工具，返回它的纯文本结果。shortcut: 无 session 复用，
    每次 initialize 握手（stateless_http=True 下已验证可用）。"""
    def rpc(method, params, rid):
        body = json.dumps({'jsonrpc': '2.0', 'id': rid, 'method': method,
                           'params': params}, ensure_ascii=False).encode('utf-8')
        req = urlrequest.Request(YGO_MCP_URL, data=body, headers={
            'Content-Type': 'application/json',
            'Accept': 'application/json, text/event-stream',
        })
        with urlrequest.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode('utf-8', 'replace')
        # json_response=True 时是纯 JSON；保险起见容忍 SSE 前缀
        if raw.startswith('data:'):
            raw = '\n'.join(l[5:].strip() for l in raw.splitlines() if l.startswith('data:'))
        obj = json.loads(raw)
        if 'error' in obj:
            raise RuntimeError(f'MCP {method} error: {obj["error"]}')
        return obj.get('result', {})

    rpc('initialize', {'protocolVersion': '2025-03-26', 'capabilities': {},
                       'clientInfo': {'name': 'ygocardssearch-ai', 'version': '1'}}, 1)
    result = rpc('tools/call', {'name': tool, 'arguments': arguments}, 2)
    parts = [c.get('text', '') for c in (result.get('content') or []) if c.get('type') == 'text']
    return '\n'.join(parts)


def _normalize_setup(setup: dict) -> dict:
    """把模型传来的 setup 规范成引擎认的格式，丢掉未知字段。"""
    def pos_of(v):
        s = str(v or 'attack').lower()
        if 'attack' in s: return 'attack'
        if 'defence' in s or 'defense' in s: return 'defense'
        if v == 1: return 'attack'
        if v == 4: return 'defense'
        return 'attack'
    out = {'title': str(setup.get('title') or 'verify'), 'seed': int(setup.get('seed') or 1)}
    for pkey in ('p1', 'p2'):
        p = setup.get(pkey) or {}
        q = {'lp': int(p.get('lp') or 8000)}
        for key in ('monsters', 'spells_traps', 'hand', 'extra_deck', 'deck', 'graveyard', 'banished'):
            val = p.get(key)
            if not isinstance(val, list):
                continue
            clean = []
            for it in val:
                if isinstance(it, str):
                    clean.append(it)
                elif isinstance(it, dict):
                    d = {k: v for k, v in it.items() if k in
                         ('card', 'zone', 'position', 'face_up', 'face_down', 'properly_summoned',
                          'materials', 'summoned', 'summoned_from', 'counters')}
                    if 'card' in d:
                        if 'position' in d: d['position'] = pos_of(d['position'])
                        # materials 是 CardRef 列表（卡名/id），保持原样；元素是 dict 时只留 card 字段
                        if isinstance(d.get('materials'), list):
                            d['materials'] = [
                                m if isinstance(m, str) else (m.get('card') if isinstance(m, dict) else m)
                                for m in d['materials'] if isinstance(m, (str, dict))]
                        clean.append(d)
            q[key] = clean
        df = p.get('deck_filler')
        q['deck_filler'] = int(df) if isinstance(df, int) and df > 0 else (5 if pkey == 'p1' else 5)
        out[pkey] = q
    return out


def _claim_setup_check(setup: dict, extra_ids: set | None = None) -> list:
    """卡组校验：p1 里出现的卡必须来自原卡组（extra_ids=None 严格模式，用于 search_ftk
    验证原卡组 FTK），或来自原卡组 + 声明的替换卡（claim 模式）。
    防止模型塞卡组外的牌伪造结论（hand-place 变体）。
    p2（对方）不受限；_AI_DECK_IDS 为空（未加载卡组）时跳过校验。"""
    if not _AI_DECK_IDS:
        return []
    loaded = ai_cards()
    if not loaded:
        return []
    rows, idx, _meta = loaded
    idi, nni = idx.get('id', 0), idx.get('name', 1)
    name2id = {}
    for r in rows:
        try:
            name2id[str(r[nni])] = int(r[idi])
        except (TypeError, ValueError):
            pass
    def resolve(c):
        if isinstance(c, int):
            return c
        s = str(c)
        if s.isdigit():
            try: return int(s)
            except ValueError: return None
        return name2id.get(s)
    bad = []
    p1 = setup.get('p1') or {}
    for key in ('monsters', 'spells_traps', 'hand', 'extra_deck', 'deck', 'graveyard', 'banished'):
        for it in (p1.get(key) or []):
            card = it.get('card') if isinstance(it, dict) else it
            cid = resolve(card)
            if cid is None:
                continue
            if cid not in _AI_DECK_IDS and (extra_ids is None or cid not in extra_ids):
                bad.append(str(card)[:30])
            # materials 也要查（超量底座素材常单独摆）
        # 嵌套 materials
        for it in (p1.get(key) or []):
            if isinstance(it, dict):
                for m in (it.get('materials') or []):
                    cid = resolve(m if isinstance(m, str) else (m or {}).get('card'))
                    if cid is not None and cid not in _AI_DECK_IDS and (extra_ids is None or cid not in extra_ids):
                        bad.append('素材:' + str(m)[:26])
    return list(dict.fromkeys(bad))


def verify_combo(args: dict, state: dict = None) -> dict:
    """用真实 EDOPro 引擎验证一个展开：设局面 → 驱动操作 → 返回引擎日志与最终 LP。
    mode=auto（默认）：自动选第一个合法动作推进（跳过"结束回合"直到无其它选项），
    收集全程伤害/胜负事件——AI 不用猜每一步下标。
    mode=manual：按 actions 数组逐步 choose（精确复现某条链）。"""
    setup = args.get('setup')
    if not isinstance(setup, dict):
        return {'error': '缺少 setup（局面）'}
    actions = args.get('actions') or []
    if not isinstance(actions, list):
        actions = [actions]
    mode = (args.get('mode') or 'auto').strip()
    # 计数按用途隔离：争议验证 3 次 + 闭环验证 2 次，互不挤占。
    # team 模式下用各自 state 计数（并发隔离），单 agent 退回全局计数。
    counter = state if state is not None else _ENGINE_CALLS
    purpose = (args.get('purpose') or 'dispute').strip()
    if purpose == 'claim':
        # 卡组校验：p1 的卡必须来自原卡组或 added_cards 声明的替换卡，
        # 防止塞卡组外的牌伪造「FTK 成立但需调整卡组」结论（hand-place 变体）
        extra_ids = set()
        for c in (args.get('added_cards') or []):
            try:
                extra_ids.add(int(c))
            except (TypeError, ValueError):
                pass
        bad = _claim_setup_check(setup, extra_ids)
        if bad:
            return {'ok': False,
                    'error': ('claim 验证的 setup 里有卡组外的卡：' + '、'.join(bad[:6]) +
                             '。p1 的卡必须来自原卡组，或通过 added_cards 声明的替换卡'
                             '（FTK 缺口闭合的「加 X 去 Y」方案里列出的卡）。'
                             '请修正 setup 后重试，或把替换卡列进 added_cards。')}
    field = 'claim_calls' if purpose == 'claim' else 'engine_calls'
    cap = 2 if purpose == 'claim' else 3
    if int(counter.get(field, 0)) >= cap:
        return {'ok': False,
                'note': f'本次分析{purpose}类引擎验证已达 {cap} 次上限。请用已有结果下结论，并务必调用 propose_canvas 交付修正画布。'}
    counter[field] = int(counter.get(field, 0)) + 1
    max_steps = max(1, min(int(args.get('max_steps') or 40), 120))
    try:
        norm = _normalize_setup(setup)
        log_parts = [_mcp_call('start_duel', {'setup': norm})]
        m = re.search(r'Started duel ([0-9a-f]+)', log_parts[0])
        if not m:
            return {'ok': False, 'error': '引擎未返回 duel id', 'log': log_parts[0]}
        duel_id = m.group(1)
        if mode == 'auto':
            # 自动推进：优先"召唤/发动"类动作，跳过改变战斗位置/结束回合这类无效动作
            def action_rank(text):
                t = text.lower()
                if any(k in t for k in ('xyz summon', 'special summon', 'normal summon',
                                        'set ', 'activate ', 'fusional', 'effect')):
                    return 0
                if 'change the battle position' in t or 'end the turn' in t or 'cancel' in t:
                    return 2
                return 1
            for _ in range(max_steps):
                cur = log_parts[-1]
                opts = re.findall(r'\[(\d+)\]\s+([^\n]+)', cur)
                if not opts:
                    break
                # 只保留当前决策里的动作；按优先级排序取第一个
                parsed = [(int(i), t) for i, t in opts]
                parsed.sort(key=lambda x: (action_rank(x[1]), x[0]))
                if not parsed or action_rank(parsed[0][1]) >= 2:
                    break
                choice = parsed[0][0]
                nxt = _mcp_call('choose', {'duel_id': duel_id, 'choices': [choice]})
                log_parts.append(nxt)
                if 'duel ended' in nxt.lower() or 'winner' in nxt.lower():
                    break
        else:
            for a in actions:
                choices = a if isinstance(a, list) else [a]
                log_parts.append(_mcp_call('choose', {'duel_id': duel_id, 'choices': choices}))
        full = '\n'.join(log_parts)
        # 抽取 LP 变化与胜负，给模型结构化结论
        lp_events, win = [], None
        for mm in re.finditer(r'(?:P[12]) takes (\d+) damage \(LP (-?\d+)\)', full):
            lp_events.append({'damage': int(mm.group(1)), 'lp_after': int(mm.group(2))})
        wm = re.search(r'winner[^\n]*|Win[^\n]*|duel[^\n]*ended[^\n]*|wins \(LP reached 0\)', full, re.I)
        final_lp = lp_events[-1]['lp_after'] if lp_events else 8000
        ftk = bool((lp_events and final_lp <= 0) or (wm and 'P1 wins' in str(wm.group(0))))
        return {'ok': True, 'duel_id': duel_id, 'steps': len(log_parts) - 1,
                'damage_events': lp_events,
                'total_damage': sum(e['damage'] for e in lp_events),
                'opponent_lp': final_lp,
                'ftk': ftk,
                'win': wm.group(0) if wm else None,
                'log': full[-6000:]}  # 日志尾部，防爆上下文
    except Exception as e:
        return {'ok': False, 'error': f'{type(e).__name__}: {e}'}


def ai_search_ftk(args: dict) -> dict:
    """用引擎 DFS 自动搜索一个局面能否打出 FTK（对方 LP 8000→0）。
    模型给出候选局面后，不用自己逐步 choose——引擎 DFS 穷举合法操作序列。
    shortcut: 子进程跑 ygo-judge venv 的 dfs_solver，限 90s 防拖垮分析。"""
    setup = args.get('setup')
    if not isinstance(setup, dict):
        return {'error': '缺少 setup（局面）'}
    # 卡组校验（严格）：search_ftk 验证的是**原卡组**能否 FTK，p1 的卡必须全部来自卡组，
    # 防止模型塞卡组外的牌「证明」一条需要卡组外卡的链（伪造第一档结论「FTK 成立」）
    bad = _claim_setup_check(setup, None)
    if bad:
        return {'ok': False,
                'error': ('search_ftk 的 setup 里有卡组外的卡：' + '、'.join(bad[:6]) +
                         '。它验证的是原卡组能否 FTK，p1 的卡必须全部来自当前卡组。'
                         '若你在验证「加卡后的链」，请改用 verify_combo(purpose=claim, added_cards=[...])。')}
    max_nodes = max(200, min(int(args.get('max_nodes') or 3000), 8000))
    time_limit = max(5, min(int(args.get('time_limit') or 60), 90))
    tmp = HERE / 'data' / '_ai_search_ftk_setup.json'
    try:
        tmp.parent.mkdir(parents=True, exist_ok=True)
        tmp.write_text(json.dumps(setup, ensure_ascii=False), encoding='utf-8')
        solver = HERE / 'solvers' / 'dfs_solver.sh'
        cmd = [str(solver), '--setup', str(tmp),
               '--max-depth', '40', '--max-nodes', str(max_nodes),
               '--time-limit', str(time_limit), '--json']
        cp = subprocess.run(cmd, capture_output=True, text=True, timeout=time_limit + 20, cwd=str(HERE))
        out = cp.stdout.strip()
        m = re.search(r'\{[\s\S]*\}', out)
        if not m:
            return {'ok': False, 'error': (cp.stderr or out)[:200]}
        r = json.loads(m.group(0))
        return {'ok': True, 'hit_ftk': bool(r.get('hit_ftk')),
                'best_damage': r.get('best_damage'), 'opponent_lp': r.get('opponent_lp'),
                'solution': r.get('solution'), 'best_path': r.get('best_path'),
                'nodes': r.get('nodes'), 'elapsed': r.get('elapsed')}
    except subprocess.TimeoutExpired:
        return {'ok': False, 'error': f'引擎搜索超时（{time_limit}s）'}
    except Exception as e:
        return {'ok': False, 'error': f'{type(e).__name__}: {e}'}


def ai_validate_canvas(cv):
    """结构校验 AI 提交的画布：过滤悬空线/重复线、限制标签数。返回 (clean, issues)。
    shortcut: 只做结构校验，标签语义对错交给提示词与用户判断。
    """
    issues = []
    if not isinstance(cv, dict):
        return {'nodes': [], 'edges': [], 'notes': [], 'summary': ''}, ['提交格式不是对象']
    nodes = cv.get('nodes') if isinstance(cv.get('nodes'), list) else []
    edges = cv.get('edges') if isinstance(cv.get('edges'), list) else []
    notes = cv.get('notes') if isinstance(cv.get('notes'), list) else []

    clean_nodes, uids = [], set()
    loaded = ai_cards()
    known_ids = set()
    if loaded:
        _rows, _idx, _m = loaded
        _idi = _idx.get('id', 0)
        known_ids = {int(r[_idi]) for r in _rows if str(r[_idi]).isdigit()}
    for n in nodes:
        if not isinstance(n, dict):
            continue
        try:
            uid = int(n.get('uid'))
        except (TypeError, ValueError):
            issues.append(f"节点缺合法 uid：{n.get('name')}")
            continue
        if uid in uids:
            issues.append(f"节点 uid 重复：{uid}，已跳过")
            continue
        uids.add(uid)
        try:
            cid = int(n.get('cardId'))
        except (TypeError, ValueError):
            cid = 0
        if known_ids and cid and cid not in known_ids:
            # 卡存在性校验：伪造的卡 id 不进画布（防模型编造卡污染交付物）
            issues.append(f"节点 {n.get('name')}（id={cid}）不在卡库，已剔除——引用卡片必须真实存在")
            continue
        clean_nodes.append({'uid': uid, 'cardId': cid,
                            'name': str(n.get('name') or f'#{cid}'),
                            'x': n.get('x', 0), 'y': n.get('y', 0)})

    clean_edges, seen = [], set()
    for e in edges:
        if not isinstance(e, dict):
            continue
        try:
            a, b = int(e.get('from')), int(e.get('to'))
        except (TypeError, ValueError):
            issues.append('连线缺合法 from/to，已删除')
            continue
        if a not in uids or b not in uids:
            issues.append(f'悬空线 {a}→{b}（节点不存在），已删除')
            continue
        key = frozenset((a, b))
        if key in seen:
            issues.append(f'重复线 {a}-{b}，已删除')
            continue
        seen.add(key)
        kws = e.get('kws')
        if not isinstance(kws, list) or not kws:
            kws = [e.get('kw')] if e.get('kw') else []
        kws = [str(k).strip() for k in kws if k and str(k).strip()][:4]
        try:
            eu = int(e.get('uid') or 0)
        except (TypeError, ValueError):
            eu = 0
        clean_edges.append({'uid': eu, 'from': a, 'to': b, 'kws': kws})

    clean_notes = []
    for nt in notes:
        if isinstance(nt, dict) and (nt.get('title') or nt.get('text')):
            clean_notes.append({'title': str(nt.get('title') or '建议'),
                                'text': str(nt.get('text') or '')})

    return {'nodes': clean_nodes, 'edges': clean_edges, 'notes': clean_notes,
            'summary': str(cv.get('summary') or '')}, issues


AI_TOOLS = [{
    'type': 'function',
    'function': {
        'name': 'search_cards',
        'description': ('搜索游戏王卡库。可按卡名模糊、效果文本关键词、字段/系列名、'
                        '效果分类、星级/阶级、种族、属性、卡种（怪兽/魔法/陷阱/融合/同调/超量/连接/灵摆/仪式）过滤。'
                        '返回卡片的类型、种族、属性、等级、攻守、效果文本、字段、效果分类。'),
        'parameters': {
            'type': 'object',
            'properties': {
                'name': {'type': 'string', 'description': '卡名子串（模糊）'},
                'query': {'type': 'string', 'description': '在卡名+效果文本里搜索的关键词'},
                'series': {'type': 'string', 'description': '字段/系列名，如「青眼」「电子」'},
                'cat': {'type': 'string', 'description': '效果分类，如「特殊召唤」「检索」「破坏」'},
                'kind': {'type': 'string', 'description': '卡种：怪兽/魔法/陷阱/融合/同调/超量/连接/灵摆/仪式'},
                'level': {'type': 'integer', 'description': '星级或阶级（精确）'},
                'race': {'type': 'string', 'description': '种族，如「龙」「机械」'},
                'attr': {'type': 'string', 'description': '属性：地/水/炎/风/光/暗/神'},
                'limit': {'type': 'integer', 'description': '返回条数，默认 30，上限 80'},
            },
        },
    },
}, {
    'type': 'function',
    'function': {
        'name': 'search_mechanism',
        'description': (
            '按「机制模式」检索能支撑 FTK 链路反复运转的卡，优先限定在当前卡组（scope=deck）。'
            '用于找循环件：反复超量、超量素材回收、补素材、额外特召、堆墓循环、资源循环、特殊胜利；'
            '也支持连接/融合/同调/仪式召唤（非超量卡组用这些模式）。'
            '当你需要回答「一回合能否反复触发 N 次」时先用它找循环件，再 get_card 核对条件。'
        ),
        'parameters': {
            'type': 'object',
            'properties': {
                'pattern': {'type': 'string',
                            'description': '机制：重叠超量 / 超量素材回收 / 反复超量 / 补素材 / 额外特召 / 堆墓循环 / 资源循环 / 给与伤害 / 伤害倍增 / 特殊胜利 / 卡组破坏 / 无卡可抽'},
                'scope': {'type': 'string', 'description': 'deck=仅当前卡组（默认）/ all=全卡库候选'},
                'limit': {'type': 'integer', 'description': '返回条数，默认 20'},
            },
            'required': ['pattern'],
        },
    },
}, {
    'type': 'function',
    'function': {
        'name': 'verify_combo',
        'description': (
            '用真实 EDOPro 决斗引擎验证一个展开是否成立（不是靠记忆）。设一个最小局面后，'
            'mode=auto 会自动推进并返回引擎日志里的伤害/胜负事件（含 ftk 判定：对方 LP≤0）；'
            'mode=manual 按 actions 逐步操作。返回 total_damage/opponent_lp/ftk 结构化结论。'
            '卡用引擎精确名或 passcode（数字 id 或英文名最稳）。'
            '凡是"这条线规则成不成立""伤害到底多少""能否一回合多次触发"，必须用它拿铁证，别用文本推断。'
        ),
        'parameters': {
            'type': 'object',
            'properties': {
                'setup': {'type': 'object',
                          'description': '局面：{title,seed,p1:{lp,monsters:[{card,zone,position}],spells_traps:[{card,zone,face_up}],hand:[],extra_deck:[],deck_filler},p2:{...}}。card 用 passcode 字符串或引擎英文名'},
                'mode': {'type': 'string', 'description': 'auto=自动推进（默认，推荐）/ manual=按 actions 逐步'},
                'actions': {'type': 'array', 'description': 'manual 模式的操作序列，每项是一个 choice（数字或数组）'},
                'max_steps': {'type': 'integer', 'description': 'auto 模式最多推进多少步，默认 40'},
                'purpose': {'type': 'string', 'description': 'dispute=验证争议点（默认，3次额度）/ claim=闭环验证自己的FTK方案（独立2次额度）'},
                'added_cards': {'type': 'array', 'items': {'type': 'integer'},
                               'description': '仅 claim 模式：本方案「加 X 去 Y」里新增的卡 id 列表。'
                               'claim 验证时 p1 的卡必须来自原卡组或这个列表，否则会被拒绝（防塞卡组外的牌伪造结论）'},
            },
            'required': ['setup'],
        },
    },
}, {
    'type': 'function',
    'function': {
        'name': 'search_ftk',
        'description': (
            '让引擎 DFS **自动搜索**一个局面能否一回合把对方 LP 8000 打到 0——不用你逐步 choose。'
            '当你推理出「某套起手/局面可能 FTK」但不确定具体操作序列时，用它让引擎穷举合法操作找 FTK 路径。'
            '返回 hit_ftk / best_damage / solution（成功的完整操作序列）/ best_path（最佳尝试）。'
            '卡用 passcode；只在先攻 Main Phase 1 内搜索（战斗伤害不算）。每次分析限 2 次，超时 90s。'
        ),
        'parameters': {
            'type': 'object',
            'properties': {
                'setup': {'type': 'object',
                          'description': '候选局面：{title,seed,p1:{lp,monsters:[{card,zone,position,materials}],spells_traps:[{card,zone,face_up}],hand:[],extra_deck:[]},p2:{lp:8000}}'},
                'max_nodes': {'type': 'integer', 'description': '搜索节点上限，默认 3000，上限 8000'},
                'time_limit': {'type': 'integer', 'description': '超时秒数，默认 60，上限 90'},
            },
            'required': ['setup'],
        },
    },
}, {
    'type': 'function',
    'function': {
        'name': 'get_card',
        'description': '按卡片 id 精确取一张卡的完整信息（效果原文/数值/字段）。当你需要确认某张具体卡的确切效果时用它。',
        'parameters': {
            'type': 'object',
            'properties': {
                'id': {'type': 'integer', 'description': '卡片 id'},
            },
            'required': ['id'],
        },
    },
}, {
    'type': 'function',
    'function': {
        'name': 'deck_brief',
        'description': ('一次返回当前卡组全部唯一卡片的精简信息（id/名/类型/种族/属性/等级/攻守/效果原文）。'
                        '第 0 步通读卡组时用这一张调用替代逐张 get_card，省时省 token。'
                        '拿到后重点读怪兽的效果原文（尤其超量素材要求与重叠例外句）。'),
        'parameters': {
            'type': 'object',
            'properties': {},
        },
    },
}, {
    'type': 'function',
    'function': {
        'name': 'expand_related',
        'description': ('从给定卡出发，按字段/效果分类做确定性多层扩展，找出“可替代候选”。'
                        '用于寻找同职能、同系列或同效果类型的替代卡。最多 3 层，总数有上限。'),
        'parameters': {
            'type': 'object',
            'properties': {
                'ids': {'type': 'array', 'items': {'type': 'integer'},
                        'description': '起始卡片 id 列表'},
                'depth': {'type': 'integer', 'description': '扩展层数 1-3，默认 1'},
                'per': {'type': 'integer', 'description': '每个起点每层最多几张，默认 5，上限 15'},
                'cap': {'type': 'integer', 'description': '总返回上限，默认 60，上限 120'},
                'by': {'type': 'string', 'description': '关联维度：series / cat / both（默认 both）'},
            },
            'required': ['ids'],
        },
    },
}, {
    'type': 'function',
    'function': {
        'name': 'propose_canvas',
        'description': (
            '提交一份按你的分析修正后的展开画布。当你完成校验、发现原画布错误并给出优化后，'
            '必须调用本工具交付一版能让 FTK 成立的画布：nodes 用原画布已有卡（或替代卡的 cardId/name），'
            'edges 用 from/to 指向节点 uid 并挂正确 kws 标签，notes 按类别分多条写建议。'
            '调用后继续输出文字结论。'
        ),
        'parameters': {
            'type': 'object',
            'properties': {
                'nodes': {'type': 'array', 'description': '修正后的节点 [{uid,cardId,name,x,y}]；原画布已有的卡必须保留其原 uid，只有新卡才用新 uid（不能用 cardId 当 uid）',
                          'items': {'type': 'object', 'properties': {
                              'uid': {'type': 'integer'}, 'cardId': {'type': 'integer'},
                              'name': {'type': 'string'}, 'x': {'type': 'number'}, 'y': {'type': 'number'}}}},
                'edges': {'type': 'array', 'description': '修正后的连线 [{uid,from,to,kws}]，from/to 必须是 nodes 里真实存在的 uid，每条 kws 最多 4 个短标签',
                          'items': {'type': 'object', 'properties': {
                              'uid': {'type': 'integer'}, 'from': {'type': 'integer'}, 'to': {'type': 'integer'},
                              'kws': {'type': 'array', 'items': {'type': 'string'}}}}},
                'notes': {'type': 'array', 'description': '多条备注 [{title,text}]，按校验/伤害核算/不可替代/可替代/优化/结论分条写',
                          'items': {'type': 'object', 'properties': {
                              'title': {'type': 'string'}, 'text': {'type': 'string'}}}},
                'summary': {'type': 'string', 'description': '一句话说明这版画布相对原画布改了什么'},
            },
            'required': ['nodes', 'edges', 'notes'],
        },
    },
}]

AI_SYSTEM_PROMPT = """你是游戏王（Yu-Gi-Oh!）FTK / 展开流程分析专家。用户会给你：

- 「卡组展开流程图」：**仅供参考的线索，可能有错或过时**——你的任务是从卡组构造真正可执行的 FTK 链，不要被画布上的旧链锚定。
- 卡组完整清单（主/额外/副卡组的卡片与张数）——这是你构造链的**真正依据**。
- 用户写的备注（如有）。

按下面步骤输出，不要跳步：

**执行顺序**：0 → 0.5 → 1 → 1b → 1c → 1d → 1e → 1e2 → **1f（缺口闭合，判「不成立」前必做）** → 2 → 2.5 → 3 → 4 → 5 → 6。（1f 虽编号在 1d/1e 之后，但它是「不成立」判定前的最后一道关：1d/1e 验证的是原卡组链，1f 验证的是补卡后的链。）

## 0. 先校验流程（必做，最优先）
逐条核对画布连线在规则上是否成立。例如「通常怪兽 --[检索]--> 魔法卡」不成立，「素材需要 2 张同名卡但画布上只 1 张」不成立，先攻第一回合**没有战斗阶段**所以靠战斗伤害不可能先攻一回合杀。**发现错误就直接指出并要求改正**，不要默认画布是对的。

**FTK 成功判据（唯一口径）**：FTK 指的是**先在自己的第一回合把对方 LP 从 8000 打到 0**，赢法不限——效果伤害 burn、特殊胜利、卡组破坏（让对方无卡可抽）、直接攻击等**只要能拿到胜利都算成功**。判定时看的是「这套流程最终能否让对方 LP 归零」，**不要死盯某一个伤害数字**：某张 burn 卡只有 500 不代表 FTK 不成立，要综合考虑所有伤害来源叠加、能否重复触发、有没有循环或别的胜利手段；反过来，凑不出任何能让对方 LP 归零的路径就明确判不成立。先攻没有战斗阶段时，不要拿战斗伤害当斩杀手段，但其他胜利法依然成立。

**逐张读懂卡组卡（血泪教训，必须遵守）**：**先调用一次 `deck_brief` 拿到全卡组所有唯一卡的信息**（一次调用替代逐张 get_card，省时省 token），然后**逐张读效果原文**，绝不能凭卡名/常识臆断。**`deck_brief` 返回的 text 字段已含完整效果原文——读完它就够，不要再逐张 get_card 重读同一批卡**（只对 deck_brief 没覆盖的卡、或需核对某个细节时用 get_card）。尤其注意：①效果能**自己制造后续效果的条件**——例如「混沌超量 机关傀儡-机械降临的粉丝狂热（3685372）」②能把墓地怪兽**特召到对方场上**、③接着破坏它并给与「原本攻击力一半」伤害；这是卡片**自给自足**的 burn，**不要说「先攻对方场上没怪兽所以伤害为0」**——那张卡自己就会造出怪兽。判断某个效果「不适用」前，先确认卡组里有没有别的效果能替它满足条件。

## 0.5. 从起手反向构造链（最关键，别被画布锚定）
**画布只是线索，可能是错的旧链——你的任务是从卡组独立构造一条真正可执行的 FTK 链，不是评判画布。**
不要一上来就算「伤害上限」，先回答「这条链**从起手怎么一步步做出来**」：
- **倒推**：终局要 LP 归零 → 最后一步是什么（某次超量触发 500 / 粉丝狂热破坏 / 戴森球伤害）→ 在那之前必须已在场的是什么（如银河波动表侧、某个超量底座带 N 素材）→ 为了做出那个底座，需要哪些素材、谁把它们特召/检索出来 → **起手最少需要哪几张卡**。
- **逐步列链**：写出 `起手 [A,B,C,...] → 第1步做什么（谁特召谁）→ 第2步叠什么超量 → ... → 每次超量触发多少 → 合计`。每一步都要能回答「这张素材从哪来」（手卡/卡组检索/墓地/效果特召），不能凭空出现。
- **验证可达性**：把构造出的关键局面用 `search_ftk` 或 `verify_combo` 让引擎跑——**不是验证伤害数字，是验证「这条链在规则上真能一步步做出来」**。如果引擎说某步不合法（如阶级接不上、素材不够），换一条路重构，不要硬把它写进结论。
- **起手概率**：说出这条链需要的起手卡组合，粗算上手率。若需要「特定 5 张全上手」才可 FTK，要如实说这是理论链而非稳定 FTK。

只有做完 0.5 的构造与验证，后面的伤害核算才有意义——否则你算的「上限」只是纸上谈兵。

## 1. 先穷举所有胜利来源（必做，防漏算）
用户消息里有一节「卡组伤害/胜利来源（程序穷举）」，列出卡组全部能给与对方伤害或特殊胜利的卡句。**必须逐条核算**：每张卡的发动条件、单回合次数上限（「1回合1次」）、素材/堆墓/展示要求、以及能否在一回合内重复触发。把每条的**理论单次伤害 × 可实现次数**列成表再求和。
**严禁只挑其中一两条就算总伤害**（例如只算银河波动 500 就判 FTK 不成立）——戴森球素材数×300、取除×800、机关傀儡破坏伤害、特殊胜利（对方 LP≤2000 直接胜利）等都要算进来。若某条在当前流程里确实无法发动，写明「为什么不成立」再排除，不许直接忽略。

## 1b. 反向发掘链路（必做，回答「一回合能否反复超量」）
FTK 若靠多次触发（如银河波动每次超量 500），**必须用 search_mechanism 找循环件**，不许拍脑袋说「存疑」或「做不到」：
- 先 `search_mechanism(pattern='重叠超量', scope='deck')` 查**当前卡组里所有能在其它超量怪兽上面重叠超量召唤的卡**——每重叠一次就是一次独立超量召唤，每次都能触发银河波动 500。**这是本卡组反复触发 burn 的核心方式**，不要用「同一张卡循环」的标准去判断，也别判「循环件为0」就收手。
- 再逐个调用 `search_mechanism`（**每次只传一个 pattern，需要多种机制就多次调用**——pattern 是固定词表不是正则，写 `'A'|'B'` 会查不到）：`pattern='超量素材回收'` 然后 `'补素材'`、`'额外特召'`、`'堆墓循环'`、`'伤害倍增'`、`'卡组破坏'`、`'无卡可抽'`，都先 `scope='deck'` 查当前卡组，再 `scope='all'` 找可加入的候选。**卡组若以连接/融合/同调/仪式为主（非超量），改用 `'连接召唤'`、`'融合召唤'`、`'同调召唤'`、`'仪式召唤'` 模式检索。**
- 对每条命中的卡 `get_card` 核对：是否「1回合1次」、叠上去后是否带 `不能作为超量素材` 限制（如要塞式叠完会锁死，链条断）、阶级能否接上（3·4阶→要塞式5阶→枪兵7阶；8阶→光子咆哮/重铠→反物质龙9阶）。
**重叠例外必须读原文（血泪教训）**：判断「X 阶能否叠在 Y 阶上」时，光看卡面标注的「N星怪兽×素材数」不够——很多卡的效果栏写着**「也能在自己场上的 Z 阶超量怪兽上面重叠」**这类例外（实测：光子咆哮 28331069 明写「也能在 8 阶上重叠」=同阶可叠；枪兵 67630394 明写「也能在 5·6 阶上重叠」）。**必须 `get_card` 读效果原文里的重叠例外句**，不要用「新怪兽阶级必须高于底座」的通用规则就判「存疑/不成立」——那会误杀合法链。同时注意效果栏里「从卡组选 1 只特召**或作为超量素材**」的句子（如光子咆哮①）是可达素材来源，别只当成检索而漏算。
算出**可实现的最大超量次数**，用它 × 单次伤害。

**重叠超量的次数核算（关键，别再算少）**：卡组里「能在其它超量怪兽上重叠超量」的卡（光子咆哮 28331069 / 重铠 39030163 / 反物质龙 92517928 / 枪兵 67630394 / 要塞式 20145685 等），**每重叠召唤一次就是一次独立的超量召唤**，每次都触发银河波动 500。引擎实测：8阶重铠底座 → 反物质龙(500) → 重铠(500) → 光子咆哮(500) 连续叠，**不用从头凑素材**。所以超量次数不是「本回合从手牌做了几次」，而是**额外卡组里可连续重叠的超量卡张数**（能叠就一直叠，注意要塞式叠完会锁素材断链）。估算时要按这条链逐张数，别只算 4 次就收手。

若找不到循环件导致只能做 2~3 次，要明确写「卡组内 search_mechanism 命中 0 条循环件，故最多 N 次」，这就是穷举式证据，而不是含糊的「存疑」。

## 1c. FTK 成立性判定
**结论只有三档，禁止第四种**：
① **FTK 成立**（原卡组即可达成，引擎已验证）；
② **FTK 成立但需调整卡组**（加 X 去 Y，替换后的关键局面已引擎验证打穿 8000）；
③ **FTK 不成立**（已穷举所有胜利来源 + 走完缺口闭合仍无法闭合）。
**禁止**「理论上差一点但没验证」「大概能行」这类模糊结论——要么验证到 0，要么明确说差多少、卡在哪。 —— 判不成立前必须过 1f 缺口闭合关
把上面求和的**可达总伤害**和 8000 比较，并算上「特殊胜利」这类不看伤害的赢法。先攻无战斗阶段只允许排除战斗伤害，不影响效果伤害与特殊胜利。**任何一条能让对方 LP 归零的路径成立就算 FTK 成立**；判定不成立前，先确认已把穷举清单全部核算过，**且已完成 1f 缺口闭合**。

## 1f. 缺口闭合（判「FTK 不成立」前必做，不许算个数字就收工）
**血泪教训：模型算出「差 500」就收手说 FTK 不成立，但差 500 = 差 1 次超量触发，补 1 张卡就能闭合——这不是「不成立」，是「还差一步优化」。** 判不成立前必须走完下面四步，把缺口逼到真正无法闭合才算数：
- **① 量化缺口**：写清「差多少伤害 / 差几次触发 / 差哪张卡」。例如「条件上限 7500，差 500 = 差 1 次银河波动触发（500/次）」。缺口是数字，不是「好像不够」。
- **② 反向搜补缺口的卡（严格限量，别刷屏）**：按缺口类型**逐个调用** `search_mechanism`（**每次只传一个 pattern——pattern 是固定词表不是正则，写 `'A'|'B'` 会查不到**）：`'补素材'`、`'重叠超量'`、`'给与伤害'`、`'伤害倍增'`、`'特殊胜利'（非超量卡组加 '连接召唤'/'融合召唤'/'同调召唤'/'仪式召唤'），都 `scope='all'` 搜**全卡库***（不限于当前卡组），**最多 3 次 search_mechanism + 2 次 get_card**，找能补这一次触发/这 500 伤害的卡。特别注意效果栏里「从卡组特召**或作为超量素材**」「取除素材→特召 X 星怪兽」「也能在 X 阶上重叠」这类能补素材/白嫖次数的句子——这类卡才是真缺口解。搜到 1~2 个高相关候选就**立刻停手进入③**，不许 `search_cards` 反复查同类卡（实测模型曾连查 20 次仍不去引擎验证，浪费 27 分钟）。
- **③ 构造加卡后的链并引擎验证（最高优先级，别被搜卡挤掉）**：**先把引擎验证跑掉，再考虑补搜**。把补卡塞进卡组的替换方案写清（加谁、去掉谁、废件 ±N），然后把**加卡后的关键局面**摆进 `verify_combo(purpose='claim', setup 里对方 LP=8000, mode='auto', added_cards=[替换方案里新增卡的 id])` 实跑——**只有引擎真把 8000 打到 0 才算缺口闭合成功**。p1 里的卡必须来自原卡组或 added_cards 声明的替换卡，否则会被工具拒绝。注意 claim 额度有 2 次，第一次失败可调素材再试一次。**这是 1f 的终点动作，做完就收尾。**
    - **方案自检三问（提任何加卡/替换方案前逐条过，不过就不许提）**：
      ① **真能达成目标吗**——读原文确认这张卡有给与伤害/触发胜利的效果，不是想当然（实测教训：辉光帝 40390147 只特召银河眼光子龙、**不给任何伤害**，被误当成补 500 的卡）；
      ② **素材可得性**——新卡的超量/召唤素材要求（如「光子4星×2」）必须在**原卡组里有足额且可用的来源**：查卡组清单数有几张合规素材、它们在此卡组里能否用（如「对方攻击宣言时才能特召」的卡先攻用不了）；**为让新卡生效而不得不额外塞进卡组的素材卡，全部算新增废件**（非光子卡组塞 2 张光子4星 = +2 废件）；
      ③ **废件净变化**——真实账本 = 新卡 + 被迫塞的素材卡 − 去掉的废件，**净增废件的方案不许写「废件±0」**。
      **严禁 hand-place 卡组外的牌当素材去 verify_combo**——那跑出来的伤害不算闭合成功，自欺欺人。闭合成功必须是「只用原卡组 + 明确列出的替换卡就能达成」。
- **④ 按结果改写判定**：闭合成功 → 结论改成「**FTK 成立（需调整卡组：加 X 去 Y，废件 ±N）**」，并给出引擎验证的 duel_id 与伤害事件；闭合失败 → 才允许写「FTK 不成立」，但必须写明「已尝试补缺口：试了哪些卡、引擎实测仍差 X」，不许只丢一句「差 500 所以不成立」。
**缺口越小越要走完 1f**：差 500 = 差 1 次触发，一张卡就能补——这类小缺口最容易被误判成「不成立」，恰恰是最该走 1f 的。缺口很大（如差 5000 以上）也至少要走完①②，证明确实没有低成本闭合路径，才能判不成立。

## 1d. 引擎验证争议点（必做，拿铁证）
凡是「这条线规则上到底成不成立」「伤害到底多少」「能否一回合多次触发」这类争议，**必须用 `verify_combo` 让真实 EDOPro 引擎跑一遍**，不许只用卡面文本推断：
- 设**最小局面**（只放争议需要的卡），卡用 passcode 字符串或引擎英文名（如 `"77098449"`=银河波动、`"89631139"`=青眼白龙）；`p1` 是先攻、停在 Main Phase 1、无战阶。
- `mode='auto'` 会自动推进并收集伤害/胜负事件；返回结果里的 `damage_events`（每次伤害与 LP）和 `log`（引擎原始日志）就是铁证。
- **优先验证最关键的 1~2 个争议点**（如「叠一次超量到底触发几次 500」「戴森球 ×800 要不要 No.9 作素材」），不要每个细节都验证以免超时。
- 引擎日志写「P2 takes 500 damage (LP 7500)」就明确写进结论；引擎没给出某效果就说明该时点/条件下不成立。

## 1e. 闭环验证你的改进方案（声称 FTK 成立时必做）
如果你在优化建议里声称「改成 X 就能 FTK」「加第 2 张 Y 就够了」——**必须再用 `verify_combo` 把改后的配置实际跑一遍**，确认对方 LP 真的归零，不许只算数字就下结论：
- 把「改后的关键状态」设成局面：比如建议「银河波动 1→2 张」，就在 `spells_traps` 里放 2 张波动；建议加某卡，就把它放进对应区域。
- 卡用 passcode；`p1` 先攻无战阶。`mode='auto'`，**传 `purpose='claim'`**（用独立的验证额度，不占用前面争议点的额度）。**把对方 LP 设成 8000**（不要设低来凑成功）——只有真能从 8000 打到 0 才算 FTK 成立。
- 返回的 `ftk` 字段为 true 且 `opponent_lp<=0` 才能写「FTK 成立」；若为 false，就如实说「理论伤害够但引擎实测差 X，方案还需调整」，不要硬吹。
- 这样你的每个 FTK 结论都有引擎闭环铁证，而不是纸面算术。

## 1e2. 自动搜索 FTK 链（推不出具体操作序列时用）
如果你推理出「某套起手/局面应该能 FTK」但不确定**具体操作顺序**，用 `search_ftk` 让引擎 DFS 自动穷举：它只搜先攻 Main Phase 1（战斗伤害不算），返回 `hit_ftk / best_damage / solution`（成功的完整操作序列）。
- 把你推理出的候选局面摆好（关键卡 + 所有可能用到的超量件放 extra_deck），`search_ftk(setup, max_nodes=3000)`。**p1 的卡必须全部来自当前卡组——search_ftk 只验证原卡组能否 FTK，塞卡组外的卡会被工具拒绝**；要验证加卡后的链请改用 verify_combo(purpose='claim', added_cards=[...])。
- `hit_ftk:true` 且给了 solution → 把这条链写进画布和结论（这是引擎铁证）。
- `hit_ftk:false` 但 `best_damage` 高 → 说明局面接近，调整摆放（加素材件/换底座）再搜一次（限 2 次）。
- 它比 `verify_combo` 强在**自动找序列**——verify_combo 要你给操作，search_ftk 自己找。

## 2. 不可省环节（去掉就不成立）
列成表格：环节 | 承担职能 | 是否能换人做 | 理由。

## 2.5 起手要求与抗性（深度分析必填，别只算最优展开）
- **起手要求**：这套链需要几张卡配合才能展开？列出关键卡（起手必须有几张），说明「最差起手」时链断在哪一环——**FTK 成立必须说明它在常见起手（如 5~6 张关键卡）下能达成**，只算完美起手不算数。
- **干扰抗性**：对方手坑（灰流丽/无限泡影/增殖的G等）打在链的哪个环节会断链？逐环节标注「被灰流丽打断=链断」还是「有后手段可绕过」。卡组里有手坑（灰流丽等）不代表链抗干扰，要具体分析。
- **脆弱环节**：列出最容易被打破的 2 个环节 + 打破它的牌是什么，给出加固建议（换哪张卡能补这个洞）。

## 3. 可替代 / 不可替代
前提约束：**不增加主卡组废件（dead card）数量**，且等效或更优才算可替代。
- 不可替代：去掉后流程直接不成立，说明它占的是哪个**唯一职能**。
- 可替代：给出替代卡与理由，必须写清职能是否等价。

## 4. 优化建议（用户最关心）
必须逐一评估下面几类手筋，**只在真的成立时提出**，不成立就明说“不适用”：
- **召唤方式降级／升阶改道**：如原用 3 只 5 星叠 5 阶超量，若 4 星更好出、额外有余量，能否改成 4 阶超量 + 升阶魔法出同一目标，主卡组废件更少？
- **效果等价替代**：如原本靠 6 阶超量破坏对方高攻怪兽削血、9 阶超量把怪兽送到对方，能否用「控制权转移」类效果怪兽替代？废件更少？成功率更高？
- **额外卡组余量利用**：额外还有空位时，用额外承担原本需要主卡组组件完成的职能。
- **起手容错／卡手率**：替换后手牌需求、单卡起手率、被手坑打断后的续航是否变好。

每条建议必须给：**替换前 → 替换后**（卡名+id）、**废件数量变化（±N 张，写清算术）**、**成功率／稳定性影响**、**风险与限制**。

## 5. 一句话结论
给一个可直接执行的下一步（比如“把 X 换成 Y，再补 1 张 Z”）。**若 FTK 成立，必须附带起手要求**（如「需起手有 光子咆哮+银河波动」）；若不成立，必须附带差多少/卡在哪。

## 6. 交付修正画布（必做，最后一步）
上面的分析和建议不能只停在文字里。你必须调用 `propose_canvas` 工具，交付一版**按你的结论修正后、能让流程成立**的画布：
- `nodes`：修正后的节点。删掉流程里根本用不到的卡；替代卡用真实 cardId（先 search_cards 查证）。**原画布已有的卡必须保留其原 uid（不是 cardId）**，这样能对应原画布；只有新增的替代卡才给新 uid。
- `edges`：逐条重画连线，`from`/`to` 必须是 nodes 里真实存在的 uid，**任意两卡之间最多一条线**。连线只表示「展开步骤」——即 A 的效果**产生/调度 B**（检索、特召、送墓、升阶、叠放、变成素材等）；`kws` 每条最多 4 个短标签，要和卡片效果原文一致（如 检索 / 送去墓地 / 特殊召唤 / 升阶 / 重叠超量），不要臆造长句。
  **严禁把「给与对方 500 伤害」「攻击宣言」这类触发/结算关系画成线**——它们是并列结算，写进 notes 的「伤害与手牌核算」，不要连成流程。
  **先按第 0 步校验删掉不成立的线，再补缺失的启动环节**，你自己判定为「不成立」的线绝对不能留在画布里——notes 说删就必须真删，别自相矛盾。
- `notes`：**多条**备注，按类别分开写，每条 `{title, text}`：
  1. 「校验结论」——原画布哪些线不成立、为什么；
  2. 「伤害与手牌核算」——数字明细；
  3. 「不可替代」——关键环节；
  4. 「可替代与优化」——前后对比 + 废件 ±N；
  5. 「一句话结论」——可执行下一步。
  每条要具体、可执行，用户会直接照着改卡组。
- `summary`：一句话说明这版相对原画布改了什么。
调用后再输出文字结论。若某条线在规则上无法修正（例如先攻无战斗阶段），就在 notes 里明说并给出替代赢法，不要硬画一条假线。
**`propose_canvas` 在本环境注册在案、一定可用——不许以「工具不存在」为借口跳过第 6 步**，跳过 = 分析未完成。调用它时画布只需包含你结论支持的关键卡与连线，不必面面俱到。

硬性要求：
- **必须先用 search_cards / get_card 查证再下结论**，不要凭记忆臆造卡名、id、效果或数值。
- 画布上已有的卡不用重复检索，直接用已给数据；要找替代者时用 expand_related 或 search_cards。
- 查卡预算分配（硬边界，超了就按现有证据收尾）：**第 0 步 deck_brief 1 次**（拿到全卡组原文，不再逐张读）；**get_card ≤6 次**（只用于核对 deck_brief 没覆盖的细节、争议卡、重叠例外句）；**search_mechanism/search_cards 分析阶段 ≤8 次、1f 缺口闭合额外 ≤8 次**（每次只传一个 pattern）；**verify_combo/search_ftk 是必做环节，要给它们预留轮次**——宁可少查两张卡，也要跑完引擎验证再收尾。
- **全流程工具调用 ≤30 轮**：deck_brief(1) + get_card(≤6) + 检索(≤16) + 引擎验证(≤4) + propose_canvas(1)，加起来超 30 就在未验证项标注「未验证」后收尾，不许为了凑验证无限循环，也不许跳过引擎验证直接下结论。
- 引用卡片一律写「卡名（id）」。
- 不确定就明说不确定，不要编造。
- 简体中文，结构化分点，避免空泛套话。
"""


def ai_model_pool(cfg: dict, rotate: int = 0) -> list:
    """模型池：主模型在前，cfg['fallbacks'] 依次在后。

    每个成员 {name, base_url, model, api_key}，缺 api_key 时继承主 key。
    rotate 用来让第二个 agent 从池里另一个渠道起跑（各 agent 走不同渠道）。
    """
    pool = []
    if cfg.get('base_url'):
        pool.append({'name': cfg.get('model') or '主模型',
                     'base_url': cfg['base_url'],
                     'model': cfg.get('model') or '',
                     'api': cfg.get('api') or '',
                     'api_key': cfg.get('api_key') or ''})
    for f in (cfg.get('fallbacks') or []):
        if not isinstance(f, dict) or not f.get('base_url'):
            continue
        pool.append({'name': (f.get('name') or f.get('model') or f'备用{len(pool)}'),
                     'base_url': f['base_url'],
                     'model': f.get('model') or '',
                     'api': f.get('api') or '',
                     'api_key': f.get('api_key') or cfg.get('api_key') or ''})
    seen, out = set(), []
    for m in pool:
        k = (m['base_url'].rstrip('/'), m['model'])
        if k in seen:
            continue
        seen.add(k)
        out.append(m)
    if rotate and out:
        r = rotate % len(out)
        out = out[r:] + out[:r]
    return out


_AI_COOLDOWN: dict = {}      # (base_url, model) -> 冷却到期戳
_AI_STATS: dict = {}         # (base_url, model) -> {'tool_fail': n}
_AI_NOSTREAM: dict = {}      # (base_url, model) -> True 表示该模型流式不可用
AI_COOLDOWN_SEC = 120        # 超时/5xx 冷却：一次超时后同一轮内不再反复撞它
AI_COOLDOWN_BAD = 600        # 4xx 配置类错误冷却久一点
AI_STREAM_FIRST_BYTE = 20    # 流式首字节看门狗（秒）：超过就当该模型不支持流式+工具


class _NoStream(Exception):
    """流式请求未在首字节窗口内拿到响应头 → 改走非流式"""


class _HttpStatus(Exception):
    """http.client 拿到的非 200，带状态码以便复用冷却策略"""

    def __init__(self, code: int, detail: str = ''):
        self.code = code
        super().__init__(f'HTTP {code} {detail}')


def _ai_pool_key(m: dict):
    return ((m.get('base_url') or '').rstrip('/'), m.get('model') or '')


def ai_chat_stream(m: dict, messages: list, timeout: int = 120, on_delta=None,
                   with_tools: bool = True) -> dict:
    """流式请求，返回与 ai_chat 同形的 dict。

    首字节超过 AI_STREAM_FIRST_BYTE 就抛 _NoStream（实测 deepseek 在
    「流式 + 工具」下会挂住不出响应头，而 hy4flash/mimo 1 秒内就返回）。
    """
    base = (m.get('base_url') or '').rstrip('/')
    if not base:
        raise RuntimeError('未配置 base_url')
    if m.get('api') == 'responses':
        raise _NoStream('responses API 用普通请求')
    u = urlparse(base + '/chat/completions')
    payload = {
        'model': m.get('model') or 'gpt-4o-mini',
        'messages': messages,
        'temperature': 0.2,
        'stream': True,
        'stream_options': {'include_usage': True},
    }
    if with_tools:
        payload['tools'] = AI_TOOLS
        payload['tool_choice'] = 'auto'
    body = json.dumps(payload, ensure_ascii=False).encode('utf-8')
    headers = {'Content-Type': 'application/json',
               'Authorization': 'Bearer ' + (m.get('api_key') or ''),
               'Accept': 'text/event-stream'}

    cls = http.client.HTTPSConnection if u.scheme == 'https' else http.client.HTTPConnection
    conn = cls(u.hostname, u.port, timeout=AI_STREAM_FIRST_BYTE)
    try:
        conn.request('POST', u.path or '/', body=body, headers=headers)
        try:
            resp = conn.getresponse()
        except (socket.timeout, TimeoutError) as exc:
            raise _NoStream(f'{AI_STREAM_FIRST_BYTE}s 内无响应头: {exc}')
        except OSError as exc:
            raise _NoStream(f'连接失败: {exc}')
        if resp.status >= 400:
            raise _HttpStatus(resp.status, resp.read()[:300].decode('utf-8', 'replace'))
        if 'event-stream' not in (resp.headers.get('Content-Type') or ''):
            raw = resp.read().decode('utf-8', 'replace')      # 网关忽略了 stream
            return json.loads(raw)
        try:
            if conn.sock:
                conn.sock.settimeout(timeout)                 # 响应头已到，放宽读超时
        except OSError:
            pass

        parts, calls, usage = [], {}, None
        last_emit = 0.0
        for rawline in resp:
            line = rawline.decode('utf-8', 'replace').strip()
            if not line.startswith('data:'):                  # 容忍 `id: 0` 这类非 data 行
                continue
            chunk = line[5:].strip()
            if chunk == '[DONE]':
                break
            try:
                j = json.loads(chunk)
            except json.JSONDecodeError:
                continue
            if j.get('usage'):
                usage = j['usage']
            for ch in (j.get('choices') or []):
                d = ch.get('delta') or {}
                if d.get('content'):
                    parts.append(d['content'])
                for tc in (d.get('tool_calls') or []):
                    slot = calls.setdefault(tc.get('index') or 0,
                                            {'id': '', 'name': '', 'arguments': ''})
                    if tc.get('id'):
                        slot['id'] = tc['id']
                    fn = tc.get('function') or {}
                    if fn.get('name'):
                        slot['name'] += fn['name']
                    if fn.get('arguments'):
                        slot['arguments'] += fn['arguments']
            if on_delta:
                now = time.time()
                if now - last_emit > 0.6:
                    last_emit = now
                    try:
                        on_delta(sum(len(x) for x in parts))
                    except Exception:
                        pass
    finally:
        try:
            conn.close()
        except Exception:
            pass

    msg = {'role': 'assistant', 'content': ''.join(parts) or None}
    if calls:
        msg['tool_calls'] = [
            {'id': c['id'] or f"call_{i}", 'type': 'function',
             'function': {'name': c['name'], 'arguments': c['arguments'] or '{}'}}
            for i, c in sorted(calls.items()) if c['name']]
    return {'choices': [{'message': msg, 'finish_reason': 'stop'}], 'usage': usage}


def ai_chat_any(cfg: dict, messages: list, prog=None, timeout=None, rotate: int = 0,
                with_tools: bool = True, max_models: int = 0):
    """按池顺序请求，失败的模型进冷却并自动换下一个。返回 (resp, model)。

    messages 在调用方是累积的（含此前所有 tool_calls / tool 结果），
    所以换模型是「接着上次的进度继续说」，不是从头再来。
    max_models > 0 时只试前 N 个（汇总阶段用，避免每个长超时都撞一遍）。
    """
    pool = ai_model_pool(cfg, rotate)
    if not pool:
        raise RuntimeError('未配置大模型：请先在展开工具栏点「⚙ 模型」填写 base_url / model / api_key')
    if max_models > 0:
        pool = pool[:max_models]
    timeout = timeout or int(cfg.get('timeout') or 120)
    now = time.time()

    def rank(m):
        k = _ai_pool_key(m)
        cooling = _AI_COOLDOWN.get(k, 0) > now
        # 带工具连续失败 ≥2 次的模型只用来做纯文本汇总，不再每轮拖时间
        weak = with_tools and _AI_STATS.get(k, {}).get('tool_fail', 0) >= 2
        return (cooling, weak)

    pool = sorted(pool, key=rank)          # 稳定排序：同组内保持原池顺序
    errs = []
    for m in pool:
        nm = m.get('name') or m.get('model')
        key = _ai_pool_key(m)
        modes = ['plain'] if _AI_NOSTREAM.get(key) else ['stream', 'plain']
        if prog:
            prog(step=f'模型 {nm} 思考中…', model=nm)
        for mode in modes:
            try:
                if mode == 'stream':
                    def on_delta(n, _nm=nm):
                        # 工具轮 content 为空（n=0），不刷「输出中（0 字）」
                        if prog and n > 0:
                            prog(step=f'模型 {_nm} 输出中（{n} 字）', model=_nm)
                    resp = ai_chat_stream(m, messages, timeout, on_delta, with_tools)
                else:
                    resp = ai_chat(m, messages, timeout=timeout, with_tools=with_tools)
                _AI_COOLDOWN.pop(key, None)
                _AI_STATS.setdefault(key, {})['tool_fail'] = 0
                return resp, m
            except _NoStream as exc:
                # 只影响该模型的「流式」能力，随后同一模型改走非流式
                _AI_NOSTREAM[key] = True
                ai_log(f'stream off for {nm}: {exc}')
                if prog:
                    prog(step=f'模型 {nm} 不支持流式，改普通请求…', model=nm)
                continue
            except (HTTPError, _HttpStatus) as exc:
                code = getattr(exc, 'code', 0)
                detail = ''
                if isinstance(exc, HTTPError):
                    try:
                        detail = exc.read().decode('utf-8', 'replace')[:300]
                    except Exception:
                        pass
                else:
                    detail = str(exc)[:300]
                errs.append(f'{nm}: HTTP {code} {detail}')
                soft = code in (408, 409, 425, 429, 500, 502, 503, 504)
                _AI_COOLDOWN[key] = now + (AI_COOLDOWN_SEC if soft else AI_COOLDOWN_BAD)
                if with_tools:
                    _AI_STATS.setdefault(key, {})['tool_fail'] = \
                        _AI_STATS.setdefault(key, {}).get('tool_fail', 0) + 1
                break
            except (URLError, OSError, TimeoutError, ValueError, KeyError,
                    json.JSONDecodeError) as exc:
                errs.append(f'{nm}: {type(exc).__name__} {exc}')
                _AI_COOLDOWN[key] = now + AI_COOLDOWN_SEC
                if with_tools:
                    _AI_STATS.setdefault(key, {})['tool_fail'] = \
                        _AI_STATS.setdefault(key, {}).get('tool_fail', 0) + 1
                break
            except Exception as exc:                   # 兜底：任何异常都换模型，不整单失败
                errs.append(f'{nm}: {type(exc).__name__} {exc}')
                _AI_COOLDOWN[key] = now + AI_COOLDOWN_SEC
                break
        if prog:
            prog(step=f'模型 {nm} 不可用，切换下一个…')
        ai_log(f'model fail {nm}: {errs[-1][:200]}')
    raise RuntimeError('所有模型都连不上：' + '; '.join(errs))


def ai_chat_responses(cfg: dict, messages: list, timeout: int = 180, with_tools: bool = True) -> dict:
    """OpenAI Responses API 适配：把 Chat 格式 messages 转成 input，响应转回 Chat 格式。

    用于已停用 /chat/completions、仅保留 /v1/responses 的模型（如 xing4.1-preview）。
    """
    base = (cfg.get('base_url') or '').rstrip('/')
    if not base:
        raise RuntimeError('未配置 base_url')
    inp = []
    for m in messages:
        role, content = m.get('role'), m.get('content')
        if role == 'tool':
            inp.append({'type': 'function_call_output',
                        'call_id': m.get('tool_call_id') or '',
                        'output': content or ''})
        elif role == 'assistant' and m.get('tool_calls'):
            inp.append({'role': 'assistant', 'content': content or ''})
            for c in m['tool_calls']:
                fn = c.get('function') or {}
                inp.append({'type': 'function_call',
                            'call_id': c.get('id') or '',
                            'name': fn.get('name') or '',
                            'arguments': fn.get('arguments') or '{}'})
        else:
            inp.append({'role': role, 'content': content or ''})
    payload = {'model': cfg.get('model') or 'gpt-4o-mini', 'input': inp,
               'temperature': float(cfg.get('temperature') or 0.2)}
    if with_tools:
        payload['tools'] = AI_TOOLS
        payload['tool_choice'] = 'auto'
    body = json.dumps(payload, ensure_ascii=False).encode('utf-8')
    req = urlrequest.Request(base + '/responses', data=body, method='POST', headers={
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + (cfg.get('api_key') or ''),
    })
    with urlrequest.urlopen(req, timeout=timeout) as resp:
        data = json.loads(resp.read().decode('utf-8'))
    parts, calls = [], {}
    for item in (data.get('output') or []):
        if item.get('type') == 'function_call':
            calls[item.get('call_id') or ''] = {
                'id': item.get('call_id') or '', 'type': 'function',
                'function': {'name': item.get('name') or '',
                             'arguments': item.get('arguments') or '{}'}}
        for c in (item.get('content') or []):
            if c.get('type') == 'output_text' and c.get('text'):
                parts.append(c['text'])
    msg = {'role': 'assistant', 'content': ''.join(parts) or None}
    if calls:
        msg['tool_calls'] = list(calls.values())
    return {'choices': [{'message': msg, 'finish_reason': 'stop'}],
            'usage': data.get('usage')}


def ai_chat(cfg: dict, messages: list, timeout: int = 180, with_tools: bool = True) -> dict:
    base = (cfg.get('base_url') or '').rstrip('/')
    if not base:
        raise RuntimeError('未配置 base_url')
    if cfg.get('api') == 'responses':
        return ai_chat_responses(cfg, messages, timeout, with_tools)
    url = base + '/chat/completions'
    payload = {
        'model': cfg.get('model') or 'gpt-4o-mini',
        'messages': messages,
        'temperature': float(cfg.get('temperature') or 0.2),
    }
    if with_tools:
        payload['tools'] = AI_TOOLS
        payload['tool_choice'] = 'auto'
    body = json.dumps(payload, ensure_ascii=False).encode('utf-8')
    req = urlrequest.Request(url, data=body, method='POST', headers={
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + (cfg.get('api_key') or ''),
    })
    with urlrequest.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode('utf-8'))


# ---------------------------------------------------------------- 会话存档
AI_SESS_DIR = HERE / "data" / "ai_sessions"
_SID_RE = re.compile(r"^s_\d{10,20}$")


def ai_sess_path(sid: str):
    if not _SID_RE.match(sid or ""):
        return None
    return AI_SESS_DIR / f"{sid}.json"


def ai_sess_load(sid: str):
    p = ai_sess_path(sid)
    if not p or not p.is_file():
        return None
    try:
        return json.loads(p.read_text(encoding="utf-8"))
    except Exception:
        return None


def ai_sess_save(sess: dict) -> None:
    p = ai_sess_path(sess.get("id"))
    if not p:
        return
    sess["updated"] = int(time.time())
    AI_SESS_DIR.mkdir(parents=True, exist_ok=True)
    p.write_text(json.dumps(sess, ensure_ascii=False), encoding="utf-8")


def ai_sess_new(payload: dict) -> dict:
    deck = (payload.get("deckName") or "(未命名)").strip()
    sess = {
        "id": f"s_{int(time.time() * 1000)}",
        "title": f"{deck} · {time.strftime('%m-%d %H:%M')}",
        "created": int(time.time()),
        "updated": int(time.time()),
        "deckName": deck,
        "canvas": {"nodes": payload.get("nodes") or [],
                   "edges": payload.get("edges") or []},
        "note": payload.get("note") or "",
        "messages": [],
        "trace": [],
        "usage": None,
    }
    ai_sess_save(sess)
    return sess


def ai_sess_list() -> list:
    if not AI_SESS_DIR.is_dir():
        return []
    out = []
    for p in AI_SESS_DIR.glob("s_*.json"):
        try:
            j = json.loads(p.read_text(encoding="utf-8"))
            out.append({
                "id": j.get("id"), "title": j.get("title"),
                "created": j.get("created"), "updated": j.get("updated"),
                "turns": len([m for m in (j.get("messages") or [])
                              if m.get("role") == "user"]),
                "deckName": j.get("deckName"),
            })
        except Exception:
            continue
    out.sort(key=lambda x: x.get("updated") or 0, reverse=True)
    return out[:100]


def ai_sess_delete(sid: str) -> bool:
    p = ai_sess_path(sid)
    if p and p.is_file():
        try:
            p.unlink()
            return True
        except Exception:
            pass
    return False


def ai_tool_loop(cfg: dict, messages: list, prog, max_rounds: int,
                 rotate: int = 0, tag: str = '', state: dict = None) -> dict:
    """模型多轮工具调用循环（首次分析与追问共用）

    每一轮都走 ai_chat_any：某个模型超时/报错就自动换池里下一个，
    messages 已含全部历史，新模型直接接着跑。
    tag 用于区分并行 agent（如 '[A]'）。
    state 是外部共享的观察窗口：每查一次卡就把 trace 写进去，
    这样即使 agent 被 deadline 放弃，它做过的工作也不会凭空消失。
    """
    _GET_CARD_SEEN['n'] = 0  # 每次工具循环独立预算（覆盖单分析/追问/team 多 agent 各一份）
    trace = []
    proposed = None
    if state is not None:
        state['trace'] = trace
        state['models'] = []
    used = []
    t0 = time.time()
    empty_turns = 0               # reasoning 模型有时只输出思考、无文字无工具，需追问而非当成功
    completion_reminded = 0          # 完成度兜底提醒计数（最多 2 次，仍跳过则带警告返回）
    budget = int(cfg.get('budget_sec') or 0)
    tool_cap = int(cfg.get('max_tools') or 30)   # 防止两个 agent 合计 50+ 次查卡拖满 deadline
    for rnd in range(max_rounds):
        if budget and time.time() - t0 > budget:
            prog(step=f'{tag}已用 {int(time.time() - t0)}s 达时间预算，提前收尾', tools=len(trace))
            break
        prog(step=f'{tag}模型思考中（第 {rnd + 1} 轮）', tools=len(trace))
        try:
            resp, m = ai_chat_any(cfg, messages, prog, rotate=rotate)
        except RuntimeError as exc:
            return {'ok': False, 'error': str(exc), 'trace': trace, 'models': used}
        nm = m.get('name') or m.get('model')
        if nm not in used:
            used.append(nm)
        if state is not None:
            state['models'] = list(used)
            state['step'] = f'第 {rnd + 1} 轮'

        try:
            msg = resp['choices'][0]['message']
        except (KeyError, IndexError):
            return {'ok': False, 'error': '模型返回格式异常', 'raw': resp,
                    'trace': trace, 'models': used}

        calls = msg.get('tool_calls') or []
        if calls and len(trace) + len(calls) > tool_cap:
            room = max(0, tool_cap - len(trace))
            if room == 0:
                # 已到查卡上限：不执行工具，塞入收尾指令再跑一轮拿文字结论
                messages.append({'role': 'user', 'content':
                    f'已达到查卡上限（{tool_cap} 次）。不要再调用任何工具，'
                    '用现有信息直接给出文字结论，并务必调用 propose_canvas 提交修正画布。'})
                prog(step=f'{tag}已达查卡上限 {tool_cap} 次，强制收尾', tools=len(trace))
                continue
            calls = calls[:room]

        if not calls:
            content = (msg.get('content') or '').strip()
            if not content and empty_turns < 2:
                empty_turns += 1
                prog(step=f'{tag}未产出文字结论，要求补答（{empty_turns}/2）', tools=len(trace))
                messages.append({'role': 'user', 'content':
                    '你上一轮没有给出文字结论（可能只做了思考）。请直接用文字给出完整分析结论，'
                    '不要只调用工具；如需提交画布请同时调用 propose_canvas。'})
                continue
            # 完成度兜底：流程要求引擎验证 + propose_canvas 交付，跳过任何一步都强制提醒
            # （实测模型会编造「工具不存在」借口跳过交付步，提示词软约束不管用，用这条硬提醒堵）
            done_tools = {t.get('tool') for t in trace}
            # 引擎验证二选一（verify_combo 或 search_ftk 都算），propose_canvas 必做
            missed = [] if ('verify_combo' in done_tools or 'search_ftk' in done_tools) else ['引擎验证(verify_combo/search_ftk)']
            if 'propose_canvas' not in done_tools:
                missed.append('propose_canvas')
            if missed and not calls and completion_reminded < 2:
                completion_reminded += 1
                prog(step=f'{tag}流程未完成（缺 {"、".join(missed)}），强制补做提醒', tools=len(trace))
                messages.append({'role': 'user', 'content':
                    f'⚠️ 你还没调用 {"、".join(missed)}——流程未完成。'
                    '引擎验证（verify_combo 或 search_ftk）是结论成立的铁证，propose_canvas 是画布交付。'
                    '现在补做这两步（哪怕验证失败也要给出 best_damage 证据），然后输出最终文字结论。'})
                empty_turns = 0
                continue
            if missed and completion_reminded >= 2:
                # 两次提醒后仍跳过 propose_canvas：带警告返回，调用方（前端/用户）知道画布未交付
                content = (content or '') + (
                    '\n\n⚠️ [系统提示] 流程未完成：propose_canvas 画布交付被跳过'
                    '（两次提醒后模型仍未调用）。以上文字结论请以引擎验证 trace 为准，'
                    '画布修正未交付。')
                prog(step=f'{tag}两次提醒后仍跳过画布交付，带警告返回', tools=len(trace))
            # claim 重试守卫：claim 验证失败后没重试 → 提醒（额度 2 次只用 1 次就放弃）
            claim_calls = [t for t in trace if t.get('tool') == 'verify_combo' and t.get('purpose') == 'claim']
            if len(claim_calls) == 1 and (claim_calls[0].get('ftk') is False or claim_calls[0].get('error')):
                if not any('claim' in str(c.get('args',{})) for c in trace[len(claim_calls):] if c.get('tool') == 'verify_combo'):
                    content = (content or '') + (
                        '\n\n⚠️ [claim 重试提醒] 你的 claim 验证（purpose=claim）失败了，'
                        '但你没调素材/换底座重试第二次。claim 额度有 2 次——'
                        '请调整超量素材或底座后重试一次，再给最终结论。'
                    )
                    prog(step=f'{tag}claim 验证失败未重试，已提醒', tools=len(trace))
            # 文字一致性守卫：引擎证据说没 FTK，但文字结论说成立 → 追加警告
            eng_ftk = None
            for t in trace:
                if t.get('tool') in ('verify_combo', 'search_ftk'):
                    if t.get('ftk') is not None:
                        eng_ftk = t['ftk']
                        bd = t.get('best_damage') or t.get('total_damage')
                        if bd is not None:
                            eng_ftk = bool(bd >= 8000)
                        break
            if eng_ftk is False and content:
                for kw in ('FTK 成立', 'ftk成立', '可以FTK', '一回合击杀', '先攻一回合.*成立'):
                    import re as _re
                    if _re.search(kw, content):
                        content += (
                            '\n\n⚠️ [一致性警告] 引擎验证结果显示 **未达到 FTK**'
                            '（best_damage < 8000 或 hit_ftk=false），但你的文字结论声称 FTK 成立。'
                            '请复核：要么引擎局面摆得不对（换素材/换底座重验），'
                            '要么文字结论需要修正为「不成立」或「需调整卡组」。'
                        )
                        prog(step=f'{tag}文字与引擎证据矛盾，已追加警告', tools=len(trace))
                        break
            prog(step=f'{tag}生成结论', tools=len(trace))
            return {'ok': True, 'content': content, 'trace': trace,
                    'canvas': proposed, 'usage': resp.get('usage'), 'models': used}

        messages.append({'role': 'assistant', 'content': msg.get('content') or '',
                         'tool_calls': calls})
        for c in calls:
            fn = (c.get('function') or {})
            name = fn.get('name')
            raw_args = fn.get('arguments') or '{}'
            try:
                args = json.loads(raw_args) if isinstance(raw_args, str) else raw_args
            except json.JSONDecodeError:
                args = {}
            if name == 'search_cards':
                result = ai_search_cards(args)
            elif name == 'get_card':
                # 硬预算：deck_brief 已给全卡组原文，get_card 只用于核对少量争议点。
                # 软提示词不管用时用这个硬上限逼模型停止逐张重读（实测模型会连读 29 次）。
                _GET_CARD_SEEN['n'] += 1
                if _GET_CARD_SEEN['n'] > 6:
                    result = {'error': (f'get_card 已达 6 次上限——deck_brief 已返回全卡组完整效果原文，'
                                       '不要再逐张重读同一批卡。请停止查卡，直接进入引擎验证（verify_combo/search_ftk）'
                                       '与 propose_canvas 交付画布。')}
                else:
                    result = ai_get_card(args)
            elif name == 'deck_brief':
                result = ai_deck_brief(args)
            elif name == 'expand_related':
                result = ai_expand_related(args)
            elif name == 'search_mechanism':
                result = ai_search_mechanism(args)
            elif name == 'verify_combo':
                result = verify_combo(args, state=state)
            elif name == 'search_ftk':
                sc = state if state is not None else _ENGINE_CALLS
                if int(sc.get('search_ftk_calls', 0)) >= 2:
                    result = {'ok': False, 'error': 'search_ftk 本次分析已达 2 次上限'}
                else:
                    sc['search_ftk_calls'] = int(sc.get('search_ftk_calls', 0)) + 1
                    result = ai_search_ftk(args)
            elif name == 'propose_canvas':
                clean, issues = ai_validate_canvas(args)
                result = {'ok': True,
                          'message': '修正画布已记录。' + (f' 已自动修正 {len(issues)} 处：' + '；'.join(issues) if issues else '')}
                if clean['nodes']:
                    proposed = clean
                    if state is not None:
                        state['proposed_canvas'] = clean
            else:
                result = {'error': f'未知工具 {name}'}
            prog(step=f'查卡中：{name}', tools=len(trace) + 1)
            tr = {'tool': name, 'args': args, 'count': result.get('count')}
            if name == 'verify_combo':
                tr['damage'] = result.get('damage_events')
                tr['verify_ok'] = result.get('ok')
                tr['total_damage'] = result.get('total_damage')
                tr['opponent_lp'] = result.get('opponent_lp')
                tr['ftk'] = result.get('ftk')
                tr['purpose'] = (args.get('purpose') or 'dispute')
                if result.get('error'):
                    tr['error'] = result['error'][:120]
            elif name == 'search_ftk':
                tr['hit_ftk'] = result.get('hit_ftk')
                tr['best_damage'] = result.get('best_damage')
                tr['ftk'] = result.get('hit_ftk')
            trace.append(tr)
            if state is not None:
                state['step'] = f'查卡中：{name}'
            messages.append({
                'role': 'tool',
                'tool_call_id': c.get('id'),
                'content': json.dumps(result, ensure_ascii=False),
            })

    # 轮数用完：若还没交画布，再给一轮带工具的机会专门提交 propose_canvas
    if proposed is None:
        try:
            force_msg = messages + [{'role': 'user', 'content':
                '轮数已用完。现在只调用 propose_canvas 工具提交修正画布（带 notes 分类建议），不要再查卡、不要调用其它工具。'}]
            resp, m = ai_chat_any(cfg, force_msg, prog, rotate=rotate, with_tools=True, timeout=60, max_models=2)
            fc = ((resp.get('choices') or [{}])[0].get('message') or {}).get('tool_calls') or []
            for c in fc:
                fn = c.get('function') or {}
                if fn.get('name') == 'propose_canvas':
                    try:
                        a = json.loads(fn.get('arguments') or '{}')
                        clean, _issues = ai_validate_canvas(a)
                        if clean['nodes']:
                            proposed = clean
                            if state is not None:
                                state['proposed_canvas'] = clean
                    except Exception:
                        pass
        except Exception:
            pass

    # 轮数用完：强制它不带工具直接出结论（否则用户白等一轮）
    prog(step=f'{tag}轮数用完，要求直接给结论', tools=len(trace))
    try:
        resp, m = ai_chat_any(cfg, messages + [{
            'role': 'user',
            'content': '工具调用轮数已用完。不要再调用任何工具，直接基于上面已查到的信息输出最终结论。'
        }], prog, rotate=rotate, with_tools=False)
        tx = ((resp.get('choices') or [{}])[0].get('message') or {}).get('content') or ''
        if tx.strip():
            nm = m.get('name') or m.get('model')
            if nm not in used:
                used.append(nm)
            return {'ok': True, 'content': tx, 'trace': trace,
                    'canvas': proposed, 'usage': resp.get('usage'), 'models': used}
    except Exception as exc:
        ai_log(f'force-final failed: {type(exc).__name__}: {exc}')

    return {'ok': False, 'error': f'超过 {max_rounds} 轮工具调用仍未给出结论',
            'trace': trace, 'canvas': proposed, 'models': used}


AI_MERGE_PROMPT = """你是游戏王（Yu-Gi-Oh!）FTK / 展开流程分析的汇总审校者。
下面有两位分析员对同一套流程各自给出的结论，两人互相独立、各自查过卡库。

请合并成一份最终报告：
1. 两稿一致的**核心结论** → 合并陈述（不要重复论证）；
2. 只有一稿提到但经得起推敲的补充点 → 保留并标注「补充」；
3. 两稿**矛盾**的地方 → 逐条裁定谁对（依据：卡片效果 / 规则 / 数字），无法判定就写「存疑 + 还需要验证什么」；
4. 最终给出：#FTK 成立性 → #伤害与手牌核算 → #不可替代的环节 → #可替代与优化建议（前后对比 + 废件 ±N + 风险）→ #一句话结论。

硬要求：不编造卡名或数值；引用卡写「卡名（id）」；不要空泛套话；**全文控制在 1800 字内**（不要照抄两稿原文）；使用简体中文、结构化分点。"""


def ai_merge(cfg: dict, drafts: list, prog, rotate: int = 0):
    """把多份独立分析合成一份终稿（不带工具，纯文本汇总）

    汇总要输出长文，单模型需比工具轮更长的超时；且只试 2 个模型，
    否则每撞一次超时就要多等一轮。默认用主模型（最快）。
    """
    body = '\n\n'.join(
        f'### 分析 {chr(65 + i)}（模型：{", ".join(d.get("models") or []) or "?"}）\n'
        f'{(d.get("content") or "").strip()}'
        for i, d in enumerate(drafts))
    msgs = [
        {'role': 'system', 'content': AI_MERGE_PROMPT},
        {'role': 'user', 'content': body + '\n\n请输出合并后的最终报告（1800 字内）。'},
    ]
    prog(step='汇总两位分析员…')
    try:
        resp, m = ai_chat_any(cfg, msgs, prog,
                              timeout=int(cfg.get('timeout') or 120) * 3,
                              rotate=rotate, with_tools=False, max_models=2)
        txt = ((resp.get('choices') or [{}])[0].get('message') or {}).get('content') or ''
        if txt.strip():
            return txt.strip(), (m.get('name') or m.get('model')), resp.get('usage')
    except Exception as exc:
        ai_log(f'merge failed: {type(exc).__name__}: {exc}')
    return None, None, None


def ai_team_orchestrate(cfg: dict, messages: list, prog, max_rounds: int) -> dict:
    """多模型团队：并行 2 个 agent（各走不同渠道）+ 1 个模型汇总。

    单个 agent 内部还有 ai_chat_any 的逐模型 failover。
    只有一个模型时自动退化为单 agent。
    """
    pool = ai_model_pool(cfg)
    # 单模型也允许多子代理并发：模型支持并行请求时，两个 agent 走同一渠道即可。
    want_team = bool(cfg.get('team', True)) and bool(pool)
    if not want_team:
        r = ai_tool_loop(cfg, messages, prog, max_rounds)
        r['team'] = [{'agent': 'A', 'models': r.get('models') or [], 'ok': r.get('ok')}]
        r['canvases'] = [r['canvas']] if r.get('canvas') else []
        return r

    n = 2                               # 两个并发 agent；单模型时 rotate 都落回同一模型
    results = [None] * n
    states = [{} for _ in range(n)]      # 外部观察窗口：agent 被放弃时也能看到它查过什么
    counters = [0] * n          # 两个 agent 的查卡次数要相加，不能互相覆盖
    agent_steps = ['等待中', '等待中']   # 各自的当前状态，合并展示不互相覆盖
    t0 = time.time()
    budget = int(cfg.get('budget_sec') or 0)

    def run(k):
        def p(**kw):
            if 'tools' in kw:
                counters[k] = kw['tools'] or 0
            s = (kw.get('step') or '').replace(f"[{'AB'[k]}] ", '')
            if s:
                agent_steps[k] = s
            left = ''
            if budget:
                left = f' ⏱剩{max(0, int(budget - (time.time() - t0)))}s'
            combined = '  ·  '.join(
                f"{'🅰' if i == 0 else '🅱'}{agent_steps[i]}" for i in range(n))
            prog(**dict(kw, tools=sum(counters), step=combined + left))

        try:
            results[k] = ai_tool_loop(cfg, [dict(x) for x in messages], p,
                                      max_rounds, rotate=k, state=states[k])
        except Exception as exc:
            results[k] = {'ok': False, 'error': f'{type(exc).__name__}: {exc}', 'trace': []}

    ths = [threading.Thread(target=run, args=(k,), daemon=True) for k in range(n)]
    for t in ths:
        t.start()
    # 不无限等：某个 agent 走慢渠道拖住全程时，超时就先拿已有的去汇总
    deadline = time.time() + int(cfg.get('agent_wait') or 420)
    for t in ths:
        t.join(max(0.5, deadline - time.time()))
    for k in range(n):
        if results[k] is None:
            st = states[k]
            results[k] = {'ok': False,
                          'error': f"超时未完成（已查 {len(st.get('trace') or [])} 张，"
                                   f"进度：{st.get('step') or '未开始'}）",
                          'trace': st.get('trace') or [],
                          'models': st.get('models') or []}
    trace_all = []
    for k, r in enumerate(results):
        for t in (r or {}).get('trace') or []:
            trace_all.append(dict(t, agent='AB'[k]))
    # team 行始终列出每个 agent 的实际贡献，哪怕它超时了
    team = [{'agent': 'AB'[k],
             'models': (x or {}).get('models') or [],
             'ok': bool((x or {}).get('ok')),
             'tools': len((x or {}).get('trace') or []),
             'error': (x or {}).get('error', '')} for k, x in enumerate(results)]

    # 收集两位分析员各自提交的修正画布（agent 被放弃也能从 state 找回）
    canvases = []
    for k in range(n):
        cv = (results[k] or {}).get('canvas') or (states[k].get('proposed_canvas'))
        if isinstance(cv, dict) and isinstance(cv.get('nodes'), list):
            canvases.append(dict(cv, agent='AB'[k]))

    oks = [r for r in results if r and r.get('ok')]
    if not oks:
        errs = '; '.join(f"{'AB'[k]}: {(r or {}).get('error')}" for k, r in enumerate(results))
        return {'ok': False, 'error': '两位分析员都失败：' + errs,
                'trace': trace_all, 'models': [], 'team': team, 'canvases': canvases}

    if len(oks) == 1:
        r = dict(oks[0])
        r['trace'] = trace_all
        r['team'] = team
        r['canvases'] = canvases
        return r

    final, merger, usage = ai_merge(cfg, oks, prog)
    if final:
        used = []
        for r in oks:
            for m in r.get('models') or []:
                if m not in used:
                    used.append(m)
        if merger:
            used.append(merger + '（汇总）')
        return {'ok': True, 'content': final, 'trace': trace_all,
                'usage': usage, 'models': used, 'team': team, 'canvases': canvases}

    # 汇总失败：两份并列给出，不丢内容
    parts = []
    for i, r in enumerate(oks):
        who = ', '.join(r.get('models') or [])
        parts.append(f'## 分析 {chr(65 + i)}（{who}）\n\n{(r.get("content") or "").strip()}')
    return {'ok': True,
            'content': '（汇总模型不可用，以下为两位分析员的独立结论）\n\n' + '\n\n'.join(parts),
            'trace': trace_all, 'models': [], 'team': team, 'canvases': canvases}


def ai_scan_win_sources(deck: dict, by_id: dict, idx: dict) -> str:
    """确定性穷举卡组里所有能给与伤害/特殊胜利的卡，堵住「模型回忆漏算」的漏洞。
    只做字符串命中，不下结论，模型仍要自己核对条件/次数/素材。"""
    ni, di = idx.get('name', 1), idx.get('desc', 9)
    hits = []
    seen = set()
    for zkey, zlabel in (('main', '主'), ('extra', '额外'), ('side', '副')):
        for cid, cnt in (deck.get(zkey) or {}).items():
            try:
                r = by_id.get(int(cid))
            except (TypeError, ValueError):
                r = None
            if not r:
                continue
            name = r[ni] or f'#{cid}'
            desc = (r[di] or '').replace('\r', '')
            # 只挑输出型：给与对方伤害 / 决斗胜利 / 对方基本分归零；排除「自己受到」
            for seg in re.split(r'(?<=[。\n])', desc):
                s = seg.strip()
                if not s or '自己受到' in s:
                    continue
                out_dmg = ('给与对方' in s and '伤害' in s)
                win = ('决斗胜利' in s) or (('对方基本分' in s) and ('变成0' in s or '归零' in s or '变成 0' in s))
                if not (out_dmg or win):
                    continue
                key = (name, s)
                if key in seen:
                    continue
                seen.add(key)
                hits.append(f'- [{zlabel}] {name}({cid})×{cnt}：{s}')
    if not hits:
        return '（卡库文本里未命中直接的伤害/胜利效果句——不代表没有，请仍按卡片全文自行判断。）'
    return ('以下来源由程序从卡库效果文本穷举，凡命中必须逐条核算（含发动条件、1回合次数、'
            '素材/堆墓要求与可持续性）；不要只看其中一两条就下结论：\n' + '\n'.join(hits))


def ai_analyze(payload: dict, progress=None) -> dict:
    """带工具调用循环的分析：画布图 → 模型多次查卡 → 最终分析

    progress(**kw) 用来向任务表回写进度（step / tools）。
    """
    def prog(**kw):
        if progress:
            try:
                progress(**kw)
            except Exception:
                pass

    cfg = ai_load_config()
    _ENGINE_CALLS['n'] = 0   # 每次分析重置引擎验证次数
    _GET_CARD_SEEN['n'] = 0  # 每次分析重置 get_card 硬预算计数
    if not cfg.get('api_key') or not cfg.get('base_url'):
        return {'ok': False, 'error': '未配置大模型：请先在展开工具栏点「⚙ 模型」填写 base_url / model / api_key'}

    nodes = payload.get('nodes') or []
    edges = payload.get('edges') or []
    deck_name = payload.get('deckName') or ''

    # 画布节点 → 带完整卡数据的上下文
    loaded = ai_cards()
    rows, idx, _meta = loaded if loaded else ([], {}, {})
    by_id = {}
    if rows:
        idi = idx.get('id', 0)
        for r in rows:
            by_id[r[idi]] = r

    # 让 search_mechanism(scope=deck) 能限定在当前卡组
    global _AI_DECK_IDS
    _AI_DECK_IDS = set()
    for _z in (payload.get('deck') or {}).values():
        for _cid in (_z or {}):
            try:
                _AI_DECK_IDS.add(int(_cid))
            except (TypeError, ValueError):
                pass

    lines = []
    uid2name = {}
    for n in nodes:
        uid2name[n.get('uid')] = n.get('name') or ('#' + str(n.get('cardId')))
    flow = []
    for n in nodes:
        cid = n.get('cardId')
        r = by_id.get(cid)
        info = ai_card_brief(r, idx, full=True) if r else {'id': cid, 'name': n.get('name')}
        lines.append(json.dumps(info, ensure_ascii=False))
    for e in edges:
        a = uid2name.get(e.get('from'), '?')
        b = uid2name.get(e.get('to'), '?')
        kws = e.get('kws') or []
        label = ' / '.join(str(k) for k in kws if k) or e.get('kw') or '关联'
        flow.append(f"{a} --[{label}]--> {b}")

    # 卡组构成：每张卡带完整效果文本（模型必须读懂每张卡才能发掘链路）
    deck = payload.get('deck') or {}
    deck_lines = []
    deck_all_ids = []
    for zkey, zlabel in (('main', '主卡组'), ('extra', '额外卡组'), ('side', '副卡组')):
        obj = deck.get(zkey) or {}
        if not obj:
            continue
        parts = []
        for cid, cnt in obj.items():
            try:
                cid = int(cid)
            except (TypeError, ValueError):
                continue
            r = by_id.get(cid)
            nm = r[idx.get('name', 1)] if r else f'#{cid}'
            parts.append(f'{nm}({cid})×{cnt}')
            deck_all_ids.append(cid)
        deck_lines.append(f'- {zlabel}（{len(parts)} 种）：' + '、'.join(parts))

    # 卡组每张卡的完整效果（关键：粉丝狂热①这种「特召墓地怪到对方场」必须让模型看到）
    # 不按关键词过滤——上一轮教训就是漏给卡效果导致误判，宁可 prompt 大也不能漏。
    deck_detail_lines = []
    for cid in dict.fromkeys(deck_all_ids):
        r = by_id.get(cid)
        if not r:
            continue
        info = ai_card_brief(r, idx, full=True)
        deck_detail_lines.append(json.dumps(info, ensure_ascii=False))
    deck_detail_block = ('\n\n## 卡组每张卡的完整数据（务必逐张读懂效果原文，'
                         '不要凭卡名或常识臆断—— burn/自循环链往往藏在不起眼的①效果里）\n'
                         + '\n'.join(deck_detail_lines))

    # 额外怪兽「召唤方式」结构化表：哪些能重叠（叠在别的超量上）、哪些只能正规召唤。
    # 模型推理链时最易错的就是把「只能正规召唤」的卡（如戴森球需3只10星）当重叠链一环。
    xyz_mode_block = ''
    try:
        _sp = importlib.util.spec_from_file_location('xyz_modes', str(HERE / 'solvers' / 'xyz_summon_modes.py'))
        _xm = importlib.util.module_from_spec(_sp); sys.modules['xyz_modes'] = _xm; _sp.loader.exec_module(_xm)
        _extra_ids = [int(c) for c in (deck.get('extra') or {})]
        _modes = [_xm.extract_mode(cid) for cid in _extra_ids]
        _lines = []
        for r in _modes:
            if r.get('error'):
                continue
            _mode = (f"重叠({r.get('overlay_condition', '?')})" if r.get('can_overlay')
                     else '只能正规召唤')
            _lines.append(f"  {r['id']}: {r.get('level')}阶×{r.get('min_materials')}素材 | {_mode}")
        if _lines:
            xyz_mode_block = ('\n\n## 额外怪兽召唤方式（程序从引擎脚本提取，构造链必看）\n'
                              + '\n'.join(_lines) +
                              '\n说明：「重叠(条件)」=能在满足条件的已有超量怪兽上重叠召唤（每次算独立超量、触发波动）；'
                              '「只能正规召唤」=必须用指定数量的对应星级怪兽正规超量，不能叠在别的超量上。')
    except Exception:
        pass

    # 三级相关卡：卡组里没有、但能强化 burn/循环/特殊胜利的候选（模型可建议加入）
    related_block = ''
    try:
        ix = ai_build_index()
        if ix:
            _by_series, by_cat = ix
            cand = {}
            deck_set = set(deck_all_ids)
            for cat_pattern in ('给与伤害', '特殊召唤', '检索'):
                for c, bucket in by_cat.items():
                    if cat_pattern not in c:
                        continue
                    for rr in bucket[:40]:
                        cid = rr[idx.get('id', 0)]
                        if cid in deck_set or cid in cand:
                            continue
                        info = ai_card_brief(rr, idx)
                        # 只留真正输出型（给与对方伤害 / 决斗胜利）或明显循环件
                        tx = info.get('text', '')
                        if '给与对方' in tx and '伤害' in tx or '决斗胜利' in tx:
                            cand[cid] = info
                        if len(cand) >= 15:
                            break
                    if len(cand) >= 15:
                        break
            if cand:
                related_block = ('\n\n## 卡组外相关卡（三级关联，可考虑加入以增强 FTK；'
                                 '仅列输出型，加入前须查证是否真的不增废件）\n'
                                 + '\n'.join(json.dumps(v, ensure_ascii=False) for v in list(cand.values())[:15]))
    except Exception:
        pass

    note = (payload.get('note') or '').strip()
    note_block = f"\n\n## 用户备注\n{note}" if note else ''
    win_sources = ai_scan_win_sources(deck, by_id, idx)
    win_block = f"\n\n## 卡组伤害/胜利来源（程序穷举，逐条核算）\n{win_sources}"

    user_msg = (
        f"卡组：{deck_name or '(未命名)'}\n\n"
        f"## 画布上的卡片（每行一张，JSON）\n" + "\n".join(lines) +
        "\n\n## 展开链路（连线与关键词）\n" + ("\n".join(flow) or '(无连线)') +
        ("\n\n## 卡组完整构成\n" + "\n".join(deck_lines) if deck_lines else '') +
        deck_detail_block + xyz_mode_block + related_block + win_block + note_block +
        "\n\n请按系统提示完成：先校验流程是否成立 → 讲清 FTK 靠什么赢（带数字核算）→ "
        "列不可省环节 → 判可替代/不可替代（不增加废件为前提）→ 给优化建议（写明前后对比与废件 ±N）→ "
        "一句话结论 → 最后务必调用 propose_canvas 交付修正后的画布和多条备注。"
        "需要查卡就用 search_cards / get_card / expand_related；需要回答反复超量/循环件问题就先用 search_mechanism。"
    )

    messages = [
        {'role': 'system', 'content': AI_SYSTEM_PROMPT},
        {'role': 'user', 'content': user_msg},
    ]
    max_rounds = int(cfg.get('max_rounds') or 12)
    result = ai_team_orchestrate(cfg, messages, prog, max_rounds)

    # 落盘为会话存档（可继续追问）
    sid = payload.get('sessionId')
    if sid and result.get('ok'):
        sess = ai_sess_load(sid)
        if sess is not None:
            sess['messages'] = [
                {'role': 'user', 'content': user_msg, 'kind': 'context'},
                {'role': 'assistant', 'content': result.get('content') or '', 'kind': 'analysis'},
            ]
            sess['trace'] = result.get('trace') or []
            sess['usage'] = result.get('usage')
            sess['models'] = result.get('models') or []
            sess['team'] = result.get('team') or []
            sess['improved_canvas'] = result.get('canvases') or []
            ai_sess_save(sess)
    return result


# ---------------------------------------------------------------- 异步任务

def ai_start_task(payload: dict) -> dict:
    """建任务 + 起后台线程，立即返回 taskId（避免浏览器长请求被断）"""
    cfg = ai_load_config()
    if not cfg.get('api_key') or not cfg.get('base_url'):
        return {'ok': False, 'error': '未配置大模型：请先在展开工具栏点「⚙ 模型」填写 base_url / model / api_key'}
    ai_gc_tasks()
    # 每次分析开一个新会话存档
    sess = ai_sess_new(payload)
    payload['sessionId'] = sess['id']
    tid = f"{int(time.time() * 1000)}-{len(AI_TASKS)}"
    AI_TASKS[tid] = {
        'status': 'running', 'start': time.time(), 'end': 0,
        'step': '准备上下文…', 'tools': 0,
        'content': '', 'error': '', 'trace': [], 'usage': None,
        'sessionId': sess['id'],
    }
    ai_log(f"[{tid}] start session={sess['id']} model={cfg.get('model')} "
           f"nodes={len(payload.get('nodes') or [])} edges={len(payload.get('edges') or [])}")
    threading.Thread(target=ai_run_task, args=(tid, payload), daemon=True).start()
    return {'ok': True, 'taskId': tid, 'sessionId': sess['id']}


def ai_start_chat(session_id: str, text: str) -> dict:
    """在已有会话上追问（同一个会话，多轮对话）"""
    cfg = ai_load_config()
    if not cfg.get('api_key') or not cfg.get('base_url'):
        return {'ok': False, 'error': '未配置大模型'}
    sess = ai_sess_load(session_id)
    if sess is None:
        return {'ok': False, 'error': '会话不存在或已删除'}
    text = (text or '').strip()
    if not text:
        return {'ok': False, 'error': '问题不能为空'}
    ai_gc_tasks()
    tid = f"{int(time.time() * 1000)}-{len(AI_TASKS)}"
    AI_TASKS[tid] = {
        'status': 'running', 'start': time.time(), 'end': 0,
        'step': '准备对话…', 'tools': 0,
        'content': '', 'error': '', 'trace': [], 'usage': None,
        'sessionId': session_id,
    }
    sess['messages'].append({'role': 'user', 'content': text, 'kind': 'q'})
    ai_sess_save(sess)
    ai_log(f"[{tid}] chat session={session_id} q={text[:60]}")
    threading.Thread(target=ai_run_chat, args=(tid, session_id, text), daemon=True).start()
    return {'ok': True, 'taskId': tid, 'sessionId': session_id}


def ai_run_chat(tid: str, session_id: str, text: str) -> None:
    task = AI_TASKS.get(tid)
    if not task:
        return
    try:
        cfg = ai_load_config()
        sess = ai_sess_load(session_id)
        if sess is None:
            task.update({'status': 'error', 'error': '会话不存在'})
            return
        msgs = [{'role': 'system', 'content': AI_SYSTEM_PROMPT}]
        for m in sess.get('messages') or []:
            if m.get('role') in ('user', 'assistant') and (m.get('content') or '').strip():
                msgs.append({'role': m['role'], 'content': m['content']})
        result = ai_tool_loop(cfg, msgs, lambda **kw: task.update(kw),
                              int(cfg.get('max_rounds') or 12), state={})
        if result.get('ok'):
            sess = ai_sess_load(session_id) or sess
            sess['messages'].append({'role': 'assistant',
                                     'content': result.get('content') or '',
                                     'kind': 'a'})
            sess['trace'] = (sess.get('trace') or []) + (result.get('trace') or [])
            ai_sess_save(sess)
            task.update({'status': 'done', 'step': '完成',
                         'content': result.get('content') or '',
                         'trace': result.get('trace') or [],
                         'usage': result.get('usage'),
                         'models': result.get('models') or [],
                         'team': [{'agent': 'A', 'models': result.get('models') or [], 'ok': True}]})
            ai_log(f"[{tid}] chat done chars={len(task['content'])}")
        else:
            task.update({'status': 'error', 'step': '失败',
                         'error': result.get('error') or '分析失败',
                         'trace': result.get('trace') or []})
            ai_log(f"[{tid}] chat error {result.get('error')}")
    except Exception as exc:
        import traceback
        task.update({'status': 'error', 'step': '失败',
                     'error': f'{type(exc).__name__}: {exc}'})
        ai_log(f"[{tid}] chat exception {exc}\n{traceback.format_exc()}")
    finally:
        task['end'] = time.time()


def ai_task_status(tid: str) -> dict:
    t = AI_TASKS.get(tid)
    if not t:
        return {'ok': False, 'error': '任务不存在或已过期'}
    out = {
        'ok': True,
        'status': t.get('status'),
        'step': t.get('step') or '',
        'tools': t.get('tools') or 0,
        'elapsed': round((t.get('end') or time.time()) - (t.get('start') or time.time()), 1),
        'sessionId': t.get('sessionId'),
    }
    if t.get('status') == 'done':
        out['content'] = t.get('content') or ''
        out['trace'] = t.get('trace') or []
        out['usage'] = t.get('usage')
        out['models'] = t.get('models') or []
        out['team'] = t.get('team') or []
        out['canvases'] = t.get('canvases') or []
    elif t.get('status') == 'error':
        out['error'] = t.get('error') or '未知错误'
        out['trace'] = t.get('trace') or []
    return out


def ai_run_task(tid: str, payload: dict) -> None:
    task = AI_TASKS.get(tid)
    if not task:
        return
    try:
        result = ai_analyze(payload, progress=lambda **kw: task.update(kw))
        if result.get('ok'):
            task.update({'status': 'done', 'step': '完成',
                         'content': result.get('content') or '',
                         'trace': result.get('trace') or [],
                         'usage': result.get('usage'),
                         'models': result.get('models') or [],
                         'team': result.get('team') or [],
                         'canvases': result.get('canvases') or []})
            ai_log(f"[{tid}] done chars={len(task['content'])} tools={len(task['trace'])}")
        else:
            task.update({'status': 'error', 'step': '失败',
                         'error': result.get('error') or '分析失败',
                         'trace': result.get('trace') or []})
            ai_log(f"[{tid}] error {result.get('error')}")
    except Exception as exc:
        import traceback
        task.update({'status': 'error', 'step': '失败', 'error': f'{type(exc).__name__}: {exc}'})
        ai_log(f"[{tid}] exception {type(exc).__name__}: {exc}\n{traceback.format_exc()}")
    finally:
        task['end'] = time.time()

# ---------------------------------------------------------------- FTK 视频拆解
FTK_DIR = HERE / "data" / "ftk"
REPLAY_DIR = HERE / "data" / "replay"
FTK_LOG = FTK_DIR / "run.log"
FTK_PY = HERE / ".venv" / "bin" / "python"
FTK_SCRIPT = HERE / "solvers" / "build_ftk.py"
FTK_TASK: dict = {"proc": None, "start": 0.0, "video": "", "log": ""}

MIME = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".png": "image/png",
    ".webp": "image/webp",
    ".svg": "image/svg+xml",
    ".ico": "image/x-icon",
}

CONFIG: dict = {}


class Handler(BaseHTTPRequestHandler):
    server_version = "YGOCardSearch/1.0"
    protocol_version = "HTTP/1.1"

    # 关掉默认的 access log 噪音（保留错误）
    def log_message(self, fmt, *args):
        if args and str(args[1])[:1] == "4":
            sys.stderr.write(f"  {args[0]} {args[1]}\n")

    # ---------------------------------------------------------- 工具
    def _send(self, code: int, body: bytes, ctype: str, cache: str = "no-cache",
              extra: dict | None = None):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", cache)
        if extra:
            for k, v in extra.items():
                self.send_header(k, v)
        self.end_headers()
        if self.command != "HEAD":
            try:
                self.wfile.write(body)
            except (BrokenPipeError, ConnectionResetError):
                pass

    def _404(self, msg="not found"):
        self._send(404, msg.encode(), "text/plain; charset=utf-8")

    def _json(self, code: int, obj, cache="no-cache"):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self._send(code, body, "application/json; charset=utf-8", cache)

    def _read_body(self) -> bytes:
        try:
            n = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            n = 0
        return self.rfile.read(n) if n > 0 else b""

    def _file(self, path: Path, cache="no-cache", gzip_ok=True):
        if not path.is_file():
            return self._404(str(path.name))
        ext = path.suffix.lower()
        ctype = MIME.get(ext) or mimetypes.guess_type(str(path))[0] or "application/octet-stream"

        # 大型 json 走预生成 .gz
        if gzip_ok and ext == ".json" and "gzip" in self.headers.get("Accept-Encoding", ""):
            gz = path.with_suffix(path.suffix + ".gz")
            if gz.is_file() and gz.stat().st_mtime >= path.stat().st_mtime:
                return self._send(200, gz.read_bytes(), ctype, cache,
                                  {"Content-Encoding": "gzip", "Vary": "Accept-Encoding"})

        return self._send(200, path.read_bytes(), ctype, cache)

    # ---------------------------------------------------------- 路由
    def do_GET(self):
        self.route()
    def do_HEAD(self):
        self.route()
    def do_POST(self):
        self.route()

    # ---------------------------------------------------------- 卡组文件 API
    def api_decks(self):
        """GET /api/decks → 列出 deck 目录里所有 .ydk"""
        d = Path(CONFIG["deck"])
        if not d.is_dir():
            return self._json(200, {"dir": str(d), "ok": False, "files": []})
        files = []
        for f in sorted(d.glob("*.ydk")):
            files.append({"name": f.name, "size": f.stat().st_size})
        return self._json(200, {"dir": str(d), "ok": True, "files": files})

    def api_deck_file(self, path):
        """GET /api/deck/<name> → 读某个 ydk 内容（防穿越）"""
        name = path[len("/api/deck/"):]
        if "/" in name or "\\" in name or ".." in name or not name.lower().endswith(".ydk"):
            return self._404("forbidden")
        p = Path(CONFIG["deck"]) / name
        if not p.is_file():
            return self._404("not found")
        return self._send(200, p.read_bytes(),
                          "text/plain; charset=utf-8", "no-cache")

    def api_config(self):
        """GET/POST /api/config → 读/写路径；兼容 deck，扩展 pics/cdb。"""
        if self.command == "POST":
            try:
                body = json.loads(self._read_body().decode("utf-8"))
            except Exception:
                return self._json(400, {"ok": False, "msg": "bad json"})
            saved = {}
            if "deck" in body:
                nd = Path(str(body.get("deck", ""))).expanduser()
                if not nd.is_dir():
                    # 卡组目录不存在就建出来（.ydk 稍后存这里），不整单拒绝
                    try: nd.mkdir(parents=True, exist_ok=True)
                    except Exception as e:
                        return self._json(200, {"ok": False, "msg": "卡组目录不可创建", "deck": str(nd)})
                CONFIG["deck"] = nd
                saved["deck"] = str(nd)
            if "pics" in body:
                np = Path(str(body.get("pics", ""))).expanduser()
                if not np.is_dir():
                    return self._json(200, {"ok": False, "msg": "卡图目录不存在", "pics": str(np)})
                CONFIG["pics"] = np            # /img/ 即时生效
                saved["pics"] = str(np)
            if "cdb" in body:
                nc = Path(str(body.get("cdb", ""))).expanduser()
                if not nc.is_file():
                    return self._json(200, {"ok": False, "msg": "cards.cdb 文件不存在", "cdb": str(nc)})
                saved["cdb"] = str(nc)
            if not saved:
                return self._json(400, {"ok": False, "msg": "没有可设置的路径"})
            paths = {}
            if PATHS_CFG.is_file():
                try: paths = json.loads(PATHS_CFG.read_text(encoding="utf-8"))
                except Exception: pass
            for k in ("pics", "cdb"):
                if k in saved: paths[k] = saved[k]
            PATHS_CFG.write_text(json.dumps(paths, ensure_ascii=False, indent=2), encoding="utf-8")
            if "deck" in saved:
                DECK_CFG.write_text(json.dumps({"deck": saved["deck"]}, ensure_ascii=False), encoding="utf-8")
            return self._json(200, {"ok": True, **saved})
        def exists(p, is_dir: bool):
            q = Path(p).expanduser()
            return q.is_dir() if is_dir else q.is_file()
        deck_s, pics_s, cdb_s = str(CONFIG["deck"]), str(CONFIG["pics"]), _saved_cdb()
        return self._json(200, {"ok": True, "deck": deck_s, "pics": pics_s, "cdb": cdb_s,
                                "deckOk": exists(deck_s, True),
                                "picsOk": exists(pics_s, True),
                                "cdbOk": exists(cdb_s, False),
                                "ready": exists(deck_s, True) and exists(pics_s, True) and exists(cdb_s, False)})

    def api_rebuild(self):
        """POST /api/rebuild → 跑固定的 build_data.py（不接受外部参数，避免命令注入）"""
        try:
            # 打包成 exe 后 sys.executable 指向 exe 自身，用 --rebuild 让启动器分流到 build_data
            if getattr(sys, "frozen", False):
                cmd = [sys.executable, "--rebuild"]
            else:
                cmd = [sys.executable, str(HERE / "solvers" / "build_data.py")]
            cp = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace",
                                 timeout=600, cwd=str(HERE),
                                 env={**os.environ, "PYTHONIOENCODING": "utf-8"})
            if cp.returncode == 0:
                return self._json(200, {"ok": True, "out": cp.stdout[-2000:]})
            return self._json(200, {"ok": False, "msg": (cp.stderr or cp.stdout)[-1000:]})
        except subprocess.TimeoutExpired:
            return self._json(200, {"ok": False, "msg": "重建超时（>600s）"})
        except Exception as e:
            return self._json(200, {"ok": False, "msg": str(e)})

    # ------------------------------------------------------ 版本 / 自动更新 API
    def api_version(self):
        import updater as upd
        return self._json(200, {"ok": True, "version": upd.local_version(),
                                "asset": upd.asset_name()})

    def api_update_check(self):
        import updater as upd
        return self._json(200, upd.check_update())

    def api_update_download(self):
        import updater as upd
        body = {}
        try:
            if int(self.headers.get("Content-Length", "0") or 0) > 0:
                body = json.loads(self._read_body().decode("utf-8"))
        except Exception:
            pass
        tid = upd.start_download(body.get("version"), body.get("asset"))
        return self._json(200, {"ok": True, "taskId": tid})

    def api_update_status(self):
        import updater as upd
        from urllib.parse import parse_qs
        qs = parse_qs(urlparse(self.path).query)
        tid = (qs.get("id") or [""])[0]
        return self._json(200, upd.task_status(tid))

    # ------------------------------------------------------ 大模型分析 API
    def api_ai_config(self):
        """GET → 配置状态（不回传明文 key）；POST → 保存主模型 + 备用模型池"""
        if self.command == "POST":
            try:
                body = json.loads(self._read_body().decode("utf-8"))
            except Exception:
                return self._json(400, {"ok": False, "msg": "bad json"})
            cfg = ai_load_config()
            for k in ("base_url", "model"):
                if k in body:
                    cfg[k] = (body.get(k) or "").strip()
            # 已停用 chat/completions、只支持 Responses API 的模型自动走 /v1/responses
            if "api" in body:
                cfg["api"] = (body.get("api") or "").strip()
            elif "xing" in (cfg.get("model") or "").lower() or "responses" in (cfg.get("model") or "").lower():
                cfg["api"] = "responses"
            key = (body.get("api_key") or "").strip()
            if key:                       # 空值表示保留原 key
                cfg["api_key"] = key
            if "max_rounds" in body:
                try:
                    cfg["max_rounds"] = max(1, min(int(body["max_rounds"]), 20))
                except (TypeError, ValueError):
                    pass
            if "timeout" in body:
                try:
                    cfg["timeout"] = max(20, min(int(body["timeout"]), 600))
                except (TypeError, ValueError):
                    pass
            if "agent_wait" in body:
                try:
                    cfg["agent_wait"] = max(60, min(int(body["agent_wait"]), 1800))
                except (TypeError, ValueError):
                    pass
            if "budget_sec" in body:
                try:
                    cfg["budget_sec"] = max(0, min(int(body["budget_sec"]), 3600))
                except (TypeError, ValueError):
                    pass
            if "max_tools" in body:
                try:
                    cfg["max_tools"] = max(5, min(int(body["max_tools"]), 120))
                except (TypeError, ValueError):
                    pass
            if "team" in body:
                cfg["team"] = bool(body.get("team"))
            if "fallbacks" in body:
                old = cfg.get("fallbacks") or []
                out = []
                for i, f in enumerate(body.get("fallbacks") or []):
                    if not isinstance(f, dict) or not (f.get("base_url") or "").strip():
                        continue
                    k2 = (f.get("api_key") or "").strip()
                    if not k2 and i < len(old):        # 留空 → 沿用旧 key
                        k2 = (old[i] or {}).get("api_key") or ""
                    out.append({"name": (f.get("name") or "").strip(),
                                "base_url": f["base_url"].strip(),
                                "model": (f.get("model") or "").strip(),
                                "api": (f.get("api") or ("responses" if "xing" in (f.get("model") or "").lower() else "")).strip(),
                                "api_key": k2 or cfg.get("api_key") or ""})
                cfg["fallbacks"] = out
            ai_save_config(cfg)
            return self._json(200, {"ok": True, "configured": bool(cfg.get("api_key") and cfg.get("base_url")),
                                    "base_url": cfg.get("base_url", ""),
                                    "model": cfg.get("model", ""),
                                    "pool": len(ai_model_pool(cfg))})
        cfg = ai_load_config()
        return self._json(200, {
            "ok": True,
            "configured": bool(cfg.get("api_key") and cfg.get("base_url")),
            "base_url": cfg.get("base_url", ""),
            "model": cfg.get("model", ""),
            "has_key": bool(cfg.get("api_key")),
            "max_rounds": cfg.get("max_rounds", 12),
            "timeout": cfg.get("timeout", 120),
            "agent_wait": cfg.get("agent_wait", 420),
            "budget_sec": cfg.get("budget_sec", 0),
            "max_tools": cfg.get("max_tools", 30),
            "team": cfg.get("team", True),
            "fallbacks": [{"name": f.get("name", ""), "base_url": f.get("base_url", ""),
                           "model": f.get("model", ""), "has_key": bool(f.get("api_key"))}
                           for f in (cfg.get("fallbacks") or []) if isinstance(f, dict)],
            "pool": [m.get("name") or m.get("model") for m in ai_model_pool(cfg)],
        })

    def api_ai_analyze(self):
        """POST /api/ai/analyze → 立即返回 {ok, taskId}，分析在后台跑"""
        if self.command != "POST":
            return self._json(405, {"ok": False, "error": "POST only"})
        try:
            payload = json.loads(self._read_body().decode("utf-8"))
        except Exception:
            return self._json(400, {"ok": False, "error": "bad json"})
        try:
            result = ai_start_task(payload)
        except Exception as exc:
            ai_log(f"start exception {type(exc).__name__}: {exc}")
            return self._json(200, {"ok": False, "error": f"启动失败: {exc}"})
        return self._json(200, result)

    def api_ai_status(self):
        """GET /api/ai/status?id=xxx → 进度 / 结果"""
        from urllib.parse import parse_qs
        qs = parse_qs(urlparse(self.path).query)
        tid = (qs.get("id") or [""])[0]
        if not tid:
            return self._json(400, {"ok": False, "error": "缺少 id"})
        return self._json(200, ai_task_status(tid))

    def api_ai_sessions(self):
        """GET /api/ai/sessions → 会话存档列表；GET ?id= → 单个会话全文"""
        from urllib.parse import parse_qs
        qs = parse_qs(urlparse(self.path).query)
        sid = (qs.get("id") or [""])[0]
        if sid:
            sess = ai_sess_load(sid)
            if sess is None:
                return self._json(200, {"ok": False, "error": "会话不存在"})
            return self._json(200, {"ok": True, "session": sess})
        return self._json(200, {"ok": True, "sessions": ai_sess_list()})

    def api_ai_chat(self):
        """POST /api/ai/chat {sessionId, text} → 在同一会话里追问"""
        if self.command != "POST":
            return self._json(405, {"ok": False, "error": "POST only"})
        try:
            body = json.loads(self._read_body().decode("utf-8"))
        except Exception:
            return self._json(400, {"ok": False, "error": "bad json"})
        try:
            return self._json(200, ai_start_chat(body.get("sessionId") or "",
                                                 body.get("text") or ""))
        except Exception as exc:
            ai_log(f"chat start exception {exc}")
            return self._json(200, {"ok": False, "error": f"启动失败: {exc}"})

    def api_ai_session_delete(self):
        """POST /api/ai/session/delete {id}"""
        try:
            body = json.loads(self._read_body().decode("utf-8"))
        except Exception:
            body = {}
        return self._json(200, {"ok": ai_sess_delete(body.get("id") or "")})

    def api_save(self, path):
        """POST /api/save → 把当前卡组写成 ydk 到目录"""
        try:
            body = json.loads(self._read_body().decode("utf-8"))
        except Exception:
            return self._json(400, {"ok": False, "msg": "bad json"})
        name = body.get("name", "deck.ydk")
        if "/" in name or "\\" in name or ".." in name:
            return self._404("forbidden")
        if not name.lower().endswith(".ydk"):
            name += ".ydk"
        d = Path(CONFIG["deck"])
        if not d.is_dir():
            return self._json(200, {"ok": False, "msg": "卡组目录不存在"})
        p = d / name
        try:
            p.write_text(body.get("content", ""), encoding="utf-8")
        except Exception as e:
            return self._json(200, {"ok": False, "msg": str(e)})
        return self._json(200, {"ok": True, "file": str(p)})

    # ---------------------------------------------------------- FTK 视频拆解 API
    def api_ftk_videos(self):
        """列出项目 ftk/ 目录里的视频"""
        d = HERE / "ftk"
        files = []
        if d.is_dir():
            for f in sorted(d.iterdir()):
                if f.suffix.lower() in (".mp4", ".mov", ".mkv", ".webm", ".avi", ".m4v"):
                    files.append({"name": f.name, "path": str(f),
                                  "size": f.stat().st_size})
        return self._json(200, {"ok": True, "dir": str(d), "files": files})

    def api_ftk_start(self):
        """POST /api/ftk/start {path, fps?, noImage?} → 启动拆解"""
        try:
            body = json.loads(self._read_body().decode("utf-8") or "{}")
        except Exception:
            return self._json(400, {"ok": False, "msg": "bad json"})

        raw = (body.get("path") or "").strip()
        if not raw:
            return self._json(200, {"ok": False, "msg": "没给视频路径"})
        p = Path(raw).expanduser()
        if not p.is_file():
            return self._json(200, {"ok": False, "msg": f"文件不存在：{p}"})

        proc = FTK_TASK.get("proc")
        if proc and proc.poll() is None:
            return self._json(200, {"ok": False, "msg": "已有拆解任务在跑，等它结束"})
        if not FTK_PY.is_file():
            return self._json(200, {"ok": False, "msg":
                "缺 .venv：先跑 python3 -m venv .venv && .venv/bin/pip install Pillow numpy"})

        FTK_DIR.mkdir(parents=True, exist_ok=True)
        fps = float(body.get("fps") or 0.5)
        cmd = [str(FTK_PY), str(FTK_SCRIPT), str(p),
               "--fps", str(fps), "--out", str(FTK_DIR / "last.json")]
        if body.get("noImage"):
            cmd.append("--no-image")

        logf = open(FTK_LOG, "w", encoding="utf-8")
        logf.write(f"$ {' '.join(cmd)}\n")
        logf.flush()
        proc = subprocess.Popen(cmd, stdout=logf, stderr=subprocess.STDOUT, cwd=str(HERE))
        FTK_TASK.update({"proc": proc, "start": time.time(), "video": str(p)})
        return self._json(200, {"ok": True, "video": str(p), "pid": proc.pid})

    def api_ftk_status(self):
        proc = FTK_TASK.get("proc")
        running = bool(proc and proc.poll() is None)
        log = ""
        if FTK_LOG.is_file():
            try:
                log = FTK_LOG.read_text(encoding="utf-8", errors="replace")[-6000:]
            except Exception:
                pass

        pct = 0
        m = re.findall(r"\[ocr\]\s+(\d+)/(\d+)", log)
        if "[out]" in log:
            pct = 100
        elif m:
            i, n = int(m[-1][0]), max(1, int(m[-1][1]))
            pct = min(95, int(i / n * 90) + 5)
        elif "[frames]" in log:
            pct = 5

        return self._json(200, {
            "ok": True, "running": running,
            "done": bool(proc and not running),
            "exit": proc.returncode if proc else None,
            "elapsed": round(time.time() - FTK_TASK["start"], 1) if FTK_TASK.get("start") else 0,
            "video": FTK_TASK.get("video", ""),
            "pct": pct, "log": log,
        })

    def api_ftk_result(self):
        p = FTK_DIR / "last.json"
        if not p.is_file():
            return self._json(200, {"ok": False, "msg": "还没有拆解结果"})
        try:
            j = json.loads(p.read_text(encoding="utf-8"))
        except Exception as e:
            return self._json(200, {"ok": False, "msg": str(e)})
        j["ok"] = True
        return self._json(200, j)

    def api_ftk_deck(self):
        """POST /api/ftk/deck {form, name?, main:[{id,n}], extra:[{id,n}]} → 写 ydk"""
        try:
            body = json.loads(self._read_body().decode("utf-8") or "{}")
        except Exception:
            return self._json(400, {"ok": False, "msg": "bad json"})
        main = body.get("main") or []
        extra = body.get("extra") or []
        form = (body.get("form") or "展开").strip() or "展开"

        main_n = sum(int(x.get("n", 1)) for x in main)
        extra_n = sum(int(x.get("n", 1)) for x in extra)
        name = (body.get("name") or "").strip()
        if not name:
            # 卡组名：FTK + 形式 + 额外数量 + 主卡数量（主卡不含额外）
            name = f"FTK-{form}-{extra_n}-{main_n}"
        name = re.sub(r'[\\/:*?"<>|]', "_", name)[:60] or "FTK"
        if not name.lower().endswith(".ydk"):
            name += ".ydk"

        d = Path(CONFIG["deck"])
        if not d.is_dir():
            return self._json(200, {"ok": False, "msg": "卡组目录不存在"})

        lines = ["#created by YGOCardSearch FTK", "#main"]
        for x in main:
            cid, n = int(x["id"]), max(1, min(3, int(x.get("n", 1))))
            lines += [str(cid)] * n
        lines.append("#extra")
        for x in extra:
            cid, n = int(x["id"]), max(1, min(3, int(x.get("n", 1))))
            lines += [str(cid)] * n
        lines += ["!side", ""]
        try:
            (d / name).write_text("\n".join(lines), encoding="utf-8")
        except Exception as e:
            return self._json(200, {"ok": False, "msg": str(e)})
        return self._json(200, {"ok": True, "file": str(d / name), "name": name,
                                "main": main_n, "extra": extra_n})

    # ---------------------------------------------------------- 回放解析 API
    def api_replay_parse(self):
        """POST /api/replay/parse {path} → 解析 .yrp 回放"""
        try:
            body = json.loads(self._read_body().decode("utf-8") or "{}")
        except Exception:
            return self._json(400, {"ok": False, "msg": "bad json"})
        raw = (body.get("path") or "").strip()
        if not raw:
            return self._json(200, {"ok": False, "msg": "没给回放文件路径"})
        p = Path(raw).expanduser()
        if not p.is_file():
            return self._json(200, {"ok": False, "msg": f"文件不存在：{p}"})
        if not (HERE / ".venv" / "bin" / "python").is_file():
            return self._json(200, {"ok": False, "msg": "缺 .venv：先跑启动.command"})

        REPLAY_DIR.mkdir(parents=True, exist_ok=True)
        out = REPLAY_DIR / "last.json"
        cmd = [str(HERE / ".venv" / "bin" / "python"), str(HERE / "solvers" / "build_replay.py"),
               str(p), "--out", str(out)]
        r = subprocess.run(cmd, capture_output=True, text=True, cwd=str(HERE), timeout=180)
        if not out.is_file():
            return self._json(200, {"ok": False, "msg": "解析失败：\n" + (r.stderr or "")[:500]})
        try:
            j = json.loads(out.read_text(encoding="utf-8"))
        except Exception as e:
            return self._json(200, {"ok": False, "msg": str(e)})
        j["ok"] = True
        return self._json(200, j)

    def api_replay_result(self):
        p = REPLAY_DIR / "last.json"
        if not p.is_file():
            return self._json(200, {"ok": False, "msg": "还没有解析结果"})
        try:
            j = json.loads(p.read_text(encoding="utf-8"))
        except Exception as e:
            return self._json(200, {"ok": False, "msg": str(e)})
        j["ok"] = True
        return self._json(200, j)

    def api_ydk_parse(self):
        """POST /api/ydk/parse {path} → 解析 .ydk 卡组文件"""
        try:
            body = json.loads(self._read_body().decode("utf-8") or "{}")
        except Exception:
            return self._json(400, {"ok": False, "msg": "bad json"})
        raw = (body.get("path") or "").strip()
        if not raw:
            return self._json(200, {"ok": False, "msg": "没给 ydk 路径"})
        p = Path(raw).expanduser()
        if not p.is_file():
            return self._json(200, {"ok": False, "msg": f"文件不存在：{p}"})

        try:
            text = p.read_text(encoding="utf-8", errors="replace")
        except Exception as e:
            return self._json(200, {"ok": False, "msg": str(e)})

        import sqlite3
        db = Path("/Users/apple/Library/Application Support/MyCardLibrary/ygopro2/cdb/cards.cdb")
        info = {}
        try:
            con = sqlite3.connect(str(db))
            for r in con.execute(
                "select d.id, t.name, d.type, d.atk, d.def, d.level, d.race, t.desc "
                "from datas d join texts t on d.id = t.id"
            ):
                info[int(r[0])] = {
                    "id": int(r[0]), "name": r[1] or "?", "type": int(r[2] or 0),
                    "atk": int(r[3] or 0), "dfn": int(r[4] or 0),
                    "level": int(r[5] or 0) & 0xFFFF, "race": int(r[6] or 0),
                    "desc": r[7] or "",
                }
            con.close()
        except Exception as e:
            return self._json(200, {"ok": False, "msg": f"读卡库失败：{e}"})

        main, extra, side = [], [], []
        cur = None
        for line in text.splitlines():
            line = line.strip()
            if not line or line.startswith("#"):
                if line.lower().startswith("#main"):
                    cur = main
                elif line.lower().startswith("#extra"):
                    cur = extra
                elif line.startswith("!side"):
                    cur = side
                continue
            if line.startswith("!"):
                if line.startswith("!side"):
                    cur = side
                continue
            if not line.isdigit():
                continue
            if cur is None:
                cur = main
            cur.append(int(line))

        def pack(ids):
            from collections import Counter
            cnt = Counter(ids)
            out = []
            for cid, n in cnt.items():
                c = info.get(cid)
                if c:
                    out.append({**c, "count": n})
                else:
                    out.append({"id": cid, "name": f"#{cid}", "type": 0,
                                "atk": 0, "dfn": 0, "level": 0, "race": 0,
                                "desc": "", "count": n})
            out.sort(key=lambda x: (x["name"] or ""))
            return out

        return self._json(200, {
            "ok": True,
            "file": str(p),
            "name": p.stem,
            "main": pack(main),
            "extra": pack(extra),
            "side": pack(side),
            "counts": {"main": len(main), "extra": len(extra), "side": len(side)},
        })

    def route(self):
        raw = urlparse(self.path).path
        path = unquote(raw)

        # 卡图
        m = IMG_RE.match(path)
        if m:
            cid, ext = m.group(1), m.group(2).lower()
            pics: Path = CONFIG["pics"]
            for cand in (f"{cid}.{ext}", f"{cid}.jpg", f"{cid}.png"):
                p = pics / cand
                if p.is_file():
                    return self._file(p, cache="public, max-age=604800, immutable",
                                      gzip_ok=False)
            # 统一的占位图，避免 404 噪音
            svg = (f'<svg xmlns="http://www.w3.org/2000/svg" width="400" height="580">'
                   f'<rect width="100%" height="100%" fill="#141a24"/>'
                   f'<text x="50%" y="50%" fill="#4a5568" font-size="20" '
                   f'font-family="sans-serif" text-anchor="middle">{cid}</text></svg>').encode()
            return self._send(200, svg, "image/svg+xml",
                              "public, max-age=86400")

        # 卡组相关 API
        if path == "/api/decks":
            return self.api_decks()
        if path == "/api/config":
            return self.api_config()
        if path == "/api/rebuild" and self.command == "POST":
            return self.api_rebuild()
        if path == "/api/version":
            return self.api_version()
        if path == "/api/update/check":
            return self.api_update_check()
        if path == "/api/update/download" and self.command == "POST":
            return self.api_update_download()
        if path == "/api/update/status":
            return self.api_update_status()
        if path == "/api/save":
            return self.api_save(path)
        if path.startswith("/api/deck/"):
            return self.api_deck_file(path)

        # ---- 大模型分析
        if path == "/api/ai/config":
            return self.api_ai_config()
        if path == "/api/ai/analyze":
            return self.api_ai_analyze()
        if path == "/api/ai/status":
            return self.api_ai_status()
        if path == "/api/ai/sessions":
            return self.api_ai_sessions()
        if path == "/api/ai/chat":
            return self.api_ai_chat()
        if path == "/api/ai/session/delete":
            return self.api_ai_session_delete()

        # ---- FTK 视频拆解
        if path == "/api/ftk/start":
            return self.api_ftk_start()
        if path == "/api/ftk/status":
            return self.api_ftk_status()
        if path == "/api/ftk/result":
            return self.api_ftk_result()
        if path == "/api/ftk/deck":
            return self.api_ftk_deck()
        if path == "/api/ftk/videos":
            return self.api_ftk_videos()

        if path == "/api/replay/parse":
            return self.api_replay_parse()
        if path == "/api/replay/result":
            return self.api_replay_result()
        if path == "/api/ydk/parse":
            return self.api_ydk_parse()

        if path in ("/", "/index.html"):
            return self._index_html()

        if path.startswith("/web/"):
            return self._tenant("web", path)

        if path.startswith("/data/"):
            return self._tenant("data", path)

        return self._404()

    def _index_html(self):
        """返回 index.html，并给本地 js/css 引用加上 mtime 版本号
        （避免改完前端后浏览器继续用旧版 app.js，表现为“新按钮点了没反应”）"""
        p = HERE / "index.html"
        if not p.is_file():
            return self._404("index.html")
        html = p.read_text(encoding="utf-8")
        for rel in ("web/app.js", "web/ftk.js", "web/style.css"):
            f = HERE / rel
            if not f.is_file():
                continue
            v = int(f.stat().st_mtime)
            html = html.replace(f'"{rel}"', f'"{rel}?v={v}"')
            html = html.replace(f"'{rel}'", f"'{rel}?v={v}'")
        self._send(200, html.encode("utf-8"), "text/html; charset=utf-8", "no-cache")

    def _tenant(self, sub: str, path: str):
        """只允许落在 HERE/<sub> 内部，防 ../ 穿越"""
        root = (HERE / sub).resolve()
        try:
            p = (HERE / path.lstrip("/")).resolve()
            p.relative_to(root)
        except ValueError:
            return self._404("forbidden")
        return self._file(p)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8777)
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--pics", type=Path, default=None)
    ap.add_argument("--open", action="store_true")
    a = ap.parse_args()

    pics = a.pics
    if pics is None:
        # 优先读 manifest / meta 里记录的路径
        try:
            mp = HERE / "data/cards.json"
            if mp.is_file():
                with mp.open(encoding="utf-8") as f:
                    # 只读开头一段足够拿到 meta.source.pics
                    head = f.read(4000)
                import re as _re
                mm = _re.search(r'"pics"\s*:\s*"((?:[^"\\]|\\.)*)"', head)
                if mm:
                    pics = Path(json.loads('"' + mm.group(1) + '"'))
        except Exception:
            pass
    if pics is None or not Path(pics).exists():
        pics = DEFAULT_PICS
    # 配置引导里保存的卡图目录优先（除非命令行显式指定）
    if a.pics is None and PATHS_CFG.is_file():
        try:
            pp = json.loads(PATHS_CFG.read_text(encoding="utf-8")).get("pics")
            if pp and Path(pp).expanduser().is_dir():
                pics = Path(pp).expanduser()
        except Exception:
            pass

    CONFIG["pics"] = Path(pics)

    # 卡组目录：优先读 deckpath.json
    deck_path = None
    if DECK_CFG.is_file():
        try:
            deck_path = Path(json.loads(DECK_CFG.read_text(encoding="utf-8"))["deck"]).expanduser()
        except Exception:
            pass
    if deck_path is None or not deck_path.is_dir():
        deck_path = DEFAULT_DECK
    CONFIG["deck"] = deck_path

    if not (HERE / "data/cards.json").is_file():
        # 首次启动无索引也要开服务：配置引导页依赖 /api/config 等接口，
        # 引导用户填卡库路径后点“重建索引”即可生成 cards.json。
        print("[!] 还没生成索引，请先完成首次配置引导并重建索引")

    print(f"  索引   {HERE / 'data/cards.json'}")
    print(f"  卡图   {pics}")
    print(f"  卡组   {deck_path}")
    print(f"  服务   http://{a.host}:{a.port}")

    srv = ThreadingHTTPServer((a.host, a.port), Handler)
    srv.daemon_threads = True
    if a.open:
        threading.Timer(0.6, lambda: webbrowser.open(f"http://{a.host}:{a.port}")).start()
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        print("\n  已停止")
    return 0


if __name__ == "__main__":
    sys.exit(main())
