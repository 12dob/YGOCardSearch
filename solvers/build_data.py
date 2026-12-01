#!/usr/bin/env python3
"""
YGOCardSearch — 数据构建器
================================================================
从 YGOPro2 的 cards.cdb(SQLite) + 卡图目录，生成前端检索用的紧凑 JSON 索引。

设计取舍（重要）:
  CDB 里已有 100% 精确的中文卡名 / 完整效果文本 / 属性种族等级攻防位域,
  所以主数据源是 CDB, 不做 OCR。OCR 只在「卡图存在但 CDB 无记录」的
  增量新卡场景下作为兜底, 见 ocr_missing.py。

用法:
  python3 build_data.py
  python3 build_data.py --cdb /path/cards.cdb --pics /path/picture/card
  python3 build_data.py --gzip        # 额外产出 cards.json.gz
"""
from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import os
import re
import sqlite3
import sys
import time
import os
from pathlib import Path

# ------------------------------------------------------------------ 常量
DEFAULT_ROOT = Path.home() / "Library/Application Support/MyCardLibrary/ygopro2"
DEFAULT_CDB = DEFAULT_ROOT / "cdb/cards.cdb"
DEFAULT_PICS = DEFAULT_ROOT / "picture/card"

# type 位域（已在真实库上对全部 54 个 type 值逐一验证，无未知位）
B_MONSTER = 0x1
B_SPELL = 0x2
B_TRAP = 0x4
B_NORMAL = 0x10
B_EFFECT = 0x20
B_FUSION = 0x40
B_RITUAL = 0x80
B_SPIRIT = 0x200
B_UNION = 0x400
B_DUAL = 0x800
B_TUNER = 0x1000
B_SYNCHRO = 0x2000
B_TOKEN = 0x4000
B_QUICKPLAY = 0x10000
B_CONTINUOUS = 0x20000
B_EQUIP = 0x40000
B_FIELD = 0x80000
B_COUNTER = 0x100000
B_FLIP = 0x200000
B_TOON = 0x400000
B_XYZ = 0x800000
B_PENDULUM = 0x1000000
B_SPSUMMON = 0x2000000
B_LINK = 0x4000000

# 属性
ATTRS = [
    (0x01, "地"), (0x02, "水"), (0x04, "炎"), (0x08, "风"),
    (0x10, "光"), (0x20, "暗"), (0x40, "神"),
]

# 种族
RACES = [
    (0x1, "战士"), (0x2, "魔法师"), (0x4, "天使"), (0x8, "恶魔"),
    (0x10, "不死"), (0x20, "机械"), (0x40, "水族"), (0x80, "炎族"),
    (0x100, "岩石"), (0x200, "鸟兽"), (0x400, "植物"), (0x800, "昆虫"),
    (0x1000, "雷"), (0x2000, "龙"), (0x4000, "兽"), (0x8000, "兽战士"),
    (0x10000, "恐龙"), (0x20000, "鱼"), (0x40000, "海龙"), (0x80000, "爬虫类"),
    (0x100000, "念动力"), (0x200000, "幻神兽"), (0x400000, "创造神"),
    (0x800000, "幻龙"), (0x1000000, "电子界"), (0x2000000, "幻想魔"),
]

# 怪兽子类（多选，位与）
MONSTER_CATS = [
    (B_NORMAL, "通常"), (B_EFFECT, "效果"), (B_RITUAL, "仪式"), (B_FUSION, "融合"),
    (B_SYNCHRO, "同调"), (B_XYZ, "超量"), (B_PENDULUM, "灵摆"), (B_LINK, "连接"),
    (B_TUNER, "调整"), (B_FLIP, "反转"), (B_DUAL, "二重"), (B_SPIRIT, "灵魂"),
    (B_UNION, "同盟"), (B_TOON, "卡通"), (B_SPSUMMON, "特殊召唤"), (B_TOKEN, "衍生物"),
]

# 魔法 / 陷阱子类：(位, 标签)，位 0 表示"无子类型"= 通常
SPELL_CATS = [
    (0, "通常"),
    (B_RITUAL, "仪式"), (B_QUICKPLAY, "速攻"), (B_CONTINUOUS, "永续"),
    (B_EQUIP, "装备"), (B_FIELD, "场地"),
]

TRAP_CATS = [
    (0, "通常"),
    (B_CONTINUOUS, "永续"), (B_COUNTER, "反击"),
]

# 输出列顺序 —— 前端 INDEX 必须与此一致
COLS = ["id", "name", "type", "atk", "def", "level", "scale",
        "race", "attr", "desc", "hasImg", "ot", "series", "cats"]

# 效果分类（来源：script/c*.lua 的 SetCategory(CATEGORY_*)，语义名本身即含义）
CAT_CN = {
    "DESTROY": "破坏", "REMOVE": "除外", "TOGRAVE": "送墓", "TOHAND": "加手卡",
    "TODECK": "回卡组", "HANDES": "丢弃手卡", "DECKDES": "卡组送墓",
    "DRAW": "抽卡", "SEARCH": "检索", "SSET": "盖放", "MSET": "里侧守备",
    "POSITION": "表示形式", "CONTROL": "控制权", "ATKCHANGE": "攻击力变化",
    "DEFCHANGE": "守备力变化", "EQUIP": "装备", "SUMMON": "召唤",
    "SPECIAL_SUMMON": "特殊召唤", "FUSION_SUMMON": "融合召唤",
    "GRAVE_SPSUMMON": "墓地特召", "DAMAGE": "给与伤害", "RECOVER": "回复",
    "DICE": "掷骰", "COIN": "投币", "COUNTER": "指示物",
    "ADD_COUNTER": "放置指示物", "REMOVE_COUNTER": "去除指示物",
    "NEGATE": "效果无效", "DISABLE": "无效",
    "DISABLE_SUMMON": "召唤无效", "DISABLE_SPECIAL_SUMMON": "特召无效",
    "DISABLE_EFFECT": "效果无效", "DISABLE_ACTIVATE": "发动无效",
    "TOEXTRA": "回额外", "GRAVE_ACTION": "墓地效果", "LEAVE_GRAVE": "离开墓地",
    "RELEASE": "解放", "TRIBUTE": "解放", "ANNONCE": "宣言", "ANNOUNCE": "宣言",
    "FUSION": "融合", "SYNCHRO": "同调", "XYZ": "超量", "LINK": "连接",
    "RITUAL": "仪式", "PENDULUM": "灵摆", "TOSS": "抛卡", "LEARN": "得到",
    "ACTIVATE": "发动", "CHAIN": "连锁", "DECKTOP": "卡组顶",
    "SHUFFLE": "洗牌", "REVEAL": "公开", "TOKEN": "衍生物", "FLIP": "反转",
    "ATTACK": "攻击", "POSITION_CHANGE": "表示形式", "DECKTOP_ACTION": "卡组顶",
}

# ----------------------------------------------------------------------------
# 文本语义分类：不依赖 Lua 脚本的 SetCategory，直接从效果文本判定。
# 补的是脚本类别标不出来、但玩家真会拿来筛的东西（“手卡破坏”“无法发动”…）
# 顺序有意义：同名先到先得，正则统一编译成一个，扫一遍就完。
# ----------------------------------------------------------------------------
TEXT_CATS = [
    ("破坏手卡", r"(?:手卡|手牌)[^。；\n]{0,10}破坏|破坏[^。；\n]{0,6}(?:手卡|手牌)"),
    ("卡组破坏", r"(?:卡组|牌组)[^。；\n]{0,10}(?:送去墓地|破坏)|(?:破坏|送去墓地)[^。；\n]{0,6}(?:卡组|牌组)"),
    ("无法发动", r"不能(?:把[^。；\n]{0,8})?发动|无法发动|不能发动"),
    ("无效并破坏", r"无效[^。；\n]{0,12}破坏"),
    ("不能攻击", r"不能攻击|攻击宣言[^。；\n]{0,8}不能"),
    ("不会被破坏", r"不会被(?:战斗|效果)?破坏|不会成为[^。；\n]{0,8}效果的对象"),
    ("除外墓地", r"(?:墓地|墓场)[^。；\n]{0,10}除外|除外[^。；\n]{0,8}墓地"),
    ("除外回收", r"除外的[^。；\n]{0,12}(?:加入手卡|回到|回到卡组|特殊召唤)"),
    ("卡组顶操作", r"卡组最上面|卡组上方|卡组顶"),
    ("直接攻击", r"直接攻击"),
    ("攻守互换", r"(?:攻击力|守备力)[^。；\n]{0,10}(?:交换|互换)"),
    ("灵摆刻度变动", r"灵摆刻度[^。；\n]{0,10}(?:变成|上升|下降|提高|降低)"),
    ("不能作为素材", r"不能作为[^。；\n]{0,8}素材"),
    ("对方回合可发动", r"对方回合[^。；\n]{0,10}发动"),
    ("同名卡限制", r"同名卡[^。；\n]{0,14}(?:1张|1只|一张|一只)"),
]

_TEXT_RE = None


def text_cats(desc: str) -> set[str]:
    """从效果文本推断语义分类（与脚本类别合并）"""
    global _TEXT_RE
    if _TEXT_RE is None:
        parts = [f"(?P<c{i}>{p})" for i, (_n, p) in enumerate(TEXT_CATS)]
        _TEXT_RE = (re.compile("|".join(parts)),
                    {f"c{i}": n for i, (n, _p) in enumerate(TEXT_CATS)})
    rx, names = _TEXT_RE
    out: set[str] = set()
    for m in rx.finditer(desc or ""):
        nm = names.get(m.lastgroup or "")
        if nm:
            out.add(nm)
    return out


def load_setnames(conf: Path) -> dict[int, str]:
    """strings.conf 的 !setname 0x<code> <中文系列名>\t<日文名>"""
    out: dict[int, str] = {}
    if not conf.is_file():
        print(f"      [warn] 未找到 {conf}，字段(系列)筛选将不可用")
        return out
    rx = re.compile(r"^!setname\s+0x([0-9a-fA-F]+)\s+(\S+)")
    for line in conf.read_text(encoding="utf-8", errors="replace").splitlines():
        m = rx.match(line.strip())
        if m:
            out[int(m.group(1), 16)] = m.group(2)
    return out


def load_card_categories(script_dir: Path) -> dict[int, set[str]]:
    """扫描 script/c<id>.lua 里的 SetCategory(...) ，提取 CATEGORY_* 语义名"""
    out: dict[int, set[str]] = {}
    if not script_dir.is_dir():
        print(f"      [warn] 未找到脚本目录 {script_dir}，效果分类将不可用")
        return out
    rx_call = re.compile(r"SetCategory\s*\(([^)]*)\)")
    rx_name = re.compile(r"CATEGORY_([A-Z_0-9]+)")
    n = 0
    for f in script_dir.glob("c*.lua"):
        stem = f.stem[1:]
        if not stem.isdigit():
            continue
        try:
            txt = f.read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue
        if "SetCategory" not in txt:
            continue
        names: set[str] = set()
        for expr in rx_call.findall(txt):
            for nm in rx_name.findall(expr):
                names.add(nm)
        if names:
            out[int(stem)] = names
            n += 1
    print(f"      脚本 {n:,} 张带 SetCategory")
    return out


def main_cat(t: int) -> str:
    if t & B_MONSTER:
        return "monster"
    if t & B_SPELL:
        return "spell"
    return "trap"


def scale_of(t: int, level: int) -> int | None:
    """灵摆卡 level 字段 = (刻度 << 24) | 等级"""
    if not (t & B_PENDULUM):
        return None
    sc = (level >> 24) & 0xFF
    return sc if 0 <= sc <= 13 else None


def build(cdb: Path, pics: Path, out_dir: Path, do_gzip: bool) -> None:
    if not cdb.exists():
        sys.exit(f"[x] CDB 不存在: {cdb}")
    if not pics.exists():
        sys.exit(f"[x] 卡图目录不存在: {pics}")

    root = cdb.parent.parent
    t0 = time.time()
    print(f"[1/6] 读取 CDB: {cdb}")
    con = sqlite3.connect(f"file:{cdb}?mode=ro", uri=True)
    cur = con.execute(
        "SELECT d.id, t.name, t.desc, d.type, d.atk, d.def, d.level, d.race, "
        "       d.attribute, d.ot, d.setcode "
        "FROM datas d LEFT JOIN texts t ON t.id = d.id ORDER BY d.id"
    )
    raw = cur.fetchall()
    con.close()
    print(f"      {len(raw):,} 条记录")

    print(f"[2/6] 加载 strings.conf (字段/系列)")
    setnames = load_setnames(root / "config" / "strings.conf")
    print(f"      {len(setnames):,} 个系列定义")

    print(f"[3/6] 扫描卡片脚本 (效果分类)")
    card_cats = load_card_categories(root / "script")

    print(f"[4/6] 扫描卡图目录: {pics}")
    pic_ids = set()
    for e in os.scandir(pics):
        if e.is_file() and e.name.lower().endswith((".jpg", ".jpeg", ".png", ".webp")):
            stem = e.name.rsplit(".", 1)[0]
            if stem.isdigit():
                pic_ids.add(int(stem))
    print(f"      卡图 {len(pic_ids):,} 张")

    print("[5/6] 解码位域 + 组装索引")
    rows = []
    attr_cnt: dict[int, int] = {}
    race_cnt: dict[int, int] = {}
    mon_cnt: dict[int, int] = {}
    spl_cnt: dict = {}
    trp_cnt: dict = {}
    main_cnt = {"monster": 0, "spell": 0, "trap": 0}
    no_img = []
    no_desc = 0
    max_level = 0
    series_cnt: dict[str, int] = {}
    cat_cnt: dict[str, int] = {}
    with_series = 0
    with_cats = 0

    for (cid, name, desc, t, atk, dfn, level, race, attr, ot, setcode) in raw:
        t = t or 0
        name = name or ""
        desc = desc or ""
        if not desc:
            no_desc += 1

        # 字段/系列（setcode 低 16 位 + 高 16 位各一个系列码）
        series = []
        sc = setcode or 0
        for part in (sc & 0xFFFF, (sc >> 16) & 0xFFFF):
            nm = setnames.get(part)
            if nm and nm not in series:
                series.append(nm)
        if series:
            with_series += 1
            for s in series:
                series_cnt[s] = series_cnt.get(s, 0) + 1

        # 效果分类（来自卡片 Lua 脚本的 SetCategory + 文本语义推断）
        cats = sorted({CAT_CN.get(n, n) for n in card_cats.get(cid, ())} | text_cats(desc))
        if cats:
            with_cats += 1
            for c in cats:
                cat_cnt[c] = cat_cnt.get(c, 0) + 1

        m = main_cat(t)
        main_cnt[m] += 1
        lv = level & 0xFFFF
        if m == "monster" and lv > max_level:
            max_level = lv

        # 计数（用于侧栏展示每个筛选项的卡数）
        # 属性 / 种族：包含 71 张「陷阱怪兽」等非怪兽卡（它们带属性/种族，可被筛出）
        if attr:
            attr_cnt[attr] = attr_cnt.get(attr, 0) + 1
        if race:
            race_cnt[race] = race_cnt.get(race, 0) + 1

        if m == "monster":
            for bit, _ in MONSTER_CATS:
                if t & bit:
                    mon_cnt[bit] = mon_cnt.get(bit, 0) + 1
        elif m == "spell":
            sub = t & (B_RITUAL | B_QUICKPLAY | B_CONTINUOUS | B_EQUIP | B_FIELD)
            spl_cnt[sub] = spl_cnt.get(sub, 0) + 1
        else:
            sub = t & (B_CONTINUOUS | B_COUNTER)
            trp_cnt[sub] = trp_cnt.get(sub, 0) + 1

        has_img = 1 if cid in pic_ids else 0
        if not has_img:
            no_img.append(cid)

        rows.append([cid, name, t, atk, dfn, lv, scale_of(t, level), race, attr, desc,
                     has_img, ot, series, cats])

    print("[6/6] 生成 meta")
    meta = {
        "generated": int(time.time() * 1000),
        "generatedText": time.strftime("%Y-%m-%d %H:%M:%S"),
        "cols": COLS,
        "total": len(rows),
        "mainCount": main_cnt,
        "maxLevel": max_level,
        "maxLevelSeen": max_level,
        "noDesc": no_desc,
        "noImg": len(no_img),
        "noImgIds": no_img[:200],
        "bits": {
            "monster": B_MONSTER, "spell": B_SPELL, "trap": B_TRAP,
            "normal": B_NORMAL, "effect": B_EFFECT, "fusion": B_FUSION,
            "ritual": B_RITUAL, "synchro": B_SYNCHRO, "xyz": B_XYZ,
            "pendulum": B_PENDULUM, "link": B_LINK, "tuner": B_TUNER,
            "flip": B_FLIP, "dual": B_DUAL, "spirit": B_SPIRIT,
            "union": B_UNION, "toon": B_TOON, "spssummon": B_SPSUMMON,
            "token": B_TOKEN, "quick": B_QUICKPLAY, "cont": B_CONTINUOUS,
            "equip": B_EQUIP, "field": B_FIELD, "counter": B_COUNTER,
        },
        "attrs": [[c, l, attr_cnt.get(c, 0)] for c, l in ATTRS],
        "races": [[c, l, race_cnt.get(c, 0)] for c, l in RACES],
        "monsterCats": [[b, l, mon_cnt.get(b, 0)] for b, l in MONSTER_CATS],
        "spellCats": [[b, l, spl_cnt.get(b, 0)] for b, l in SPELL_CATS],
        "trapCats": [[b, l, trp_cnt.get(b, 0)] for b, l in TRAP_CATS],
        "series": sorted([[k, v] for k, v in series_cnt.items()],
                         key=lambda x: -x[1]),
        "seriesCount": len(series_cnt),
        "withSeries": with_series,
        "cats": sorted([[k, v] for k, v in cat_cnt.items()], key=lambda x: -x[1]),
        "catCount": len(cat_cnt),
        "withCats": with_cats,
        "spellSubMask": B_RITUAL | B_QUICKPLAY | B_CONTINUOUS | B_EQUIP | B_FIELD,
        "trapSubMask": B_CONTINUOUS | B_COUNTER,
        "source": {
            "cdb": str(cdb),
            "cdbSize": cdb.stat().st_size,
            "cdbMtime": int(cdb.stat().st_mtime * 1000),
            "pics": str(pics),
            "picCount": len(pic_ids),
        },
    }

    print("[6/6] 写出 JSON")
    out_dir.mkdir(parents=True, exist_ok=True)
    payload = {"meta": meta, "rows": rows}
    js = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
    data = js.encode("utf-8")

    p_json = out_dir / "cards.json"
    p_json.write_bytes(data)
    print(f"      {p_json}  {len(data) / 1048576:.2f} MB")

    # file:// 兜底：同样数据包一层 JS 赋值，双击 index.html 也能用（script 不受 CORS 限制）
    p_js = out_dir / "cards.js"
    p_js.write_text("window.__YGODATA__=" + js + ";", encoding="utf-8")
    print(f"      {p_js}  {p_js.stat().st_size / 1048576:.2f} MB")

    if do_gzip:
        p_gz = out_dir / "cards.json.gz"
        with gzip.open(p_gz, "wb", compresslevel=6) as f:
            f.write(data)
        print(f"      {p_gz}  {p_gz.stat().st_size / 1048576:.2f} MB")

    man = {
        "generated": meta["generated"],
        "rows": len(rows),
        "sha256": hashlib.sha256(data).hexdigest(),
        "cdbMtime": meta["source"]["cdbMtime"],
        "picCount": len(pic_ids),
        "noImg": len(no_img),
    }
    (out_dir / "manifest.json").write_text(
        json.dumps(man, ensure_ascii=False, indent=2), encoding="utf-8")

    print(f"\n[✓] 完成 {time.time() - t0:.2f}s")
    print(f"    怪兽 {main_cnt['monster']:,} / 魔法 {main_cnt['spell']:,} / 陷阱 {main_cnt['trap']:,}")
    print(f"    无效果文本 {no_desc} 张   无卡图 {len(no_img)} 张")
    if no_img:
        print(f"    无卡图 ID: {no_img[:10]}{' ...' if len(no_img) > 10 else ''}")


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description="生成 YGOCardSearch 索引")
    # 配置引导保存的路径优先，命令行显式参数再覆盖
    _paths = Path(__file__).parent.parent / "paths.json"
    _d = {}
    if _paths.is_file():
        try: _d = json.loads(_paths.read_text(encoding="utf-8"))
        except Exception: pass
    _cdb = Path(_d["cdb"]).expanduser() if _d.get("cdb") and Path(_d["cdb"]).expanduser().is_file() else DEFAULT_CDB
    _pics = Path(_d["pics"]).expanduser() if _d.get("pics") and Path(_d["pics"]).expanduser().is_dir() else DEFAULT_PICS
    ap.add_argument("--cdb", type=Path, default=_cdb)
    ap.add_argument("--pics", type=Path, default=_pics)
    ap.add_argument("--out", type=Path, default=Path(os.environ.get("YGO_HOME") or Path(__file__).parent.parent) / "data")
    ap.add_argument("--gzip", action="store_true", help="同时产出 cards.json.gz")
    a = ap.parse_args()
    build(a.cdb, a.pics, a.out, a.gzip)
