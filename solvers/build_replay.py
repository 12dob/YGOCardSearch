#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
build_replay.py — YGOPro / EDOPro 回放文件解析

支持两种格式：
  1. 标准 YGOPro `.yrp`   — "yrp1" magic + ReplayHeader + P02/P03/P05/P06 块
  2. EDOPro  `.yrp3d`     — 自定义头，尽力而为

输出结构化事件流 JSON，供前端画全链路展开图。

用法:
  .venv/bin/python build_replay.py 回放.yrp --out data/replay/last.json
"""
from __future__ import annotations

import argparse
import json
import struct
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent.parent  # 项目根（脚本在 solvers/ 下）
DATA = HERE / "data"
OUT_DIR = DATA / "replay"

CDB = Path("/Users/apple/Library/Application Support/MyCardLibrary/ygopro2/cdb/cards.cdb")
LOCALE_EN = Path("/Users/apple/Library/Application Support/MyCardLibrary/ygopro/locales/en-US/cards.cdb")


def log(msg):
    print(msg, file=sys.stderr, flush=True)


# ---------------------------------------------------------------- 卡片名称

def load_names():
    """id -> {name, type, atk, def, level, race, desc, series}"""
    import sqlite3
    out = {}
    if not CDB.is_file():
        return out
    con = sqlite3.connect(str(CDB))
    try:
        for r in con.execute(
            "select d.id, t.name, d.type, d.atk, d.def, d.level, d.race, t.desc, d.setcode "
            "from datas d join texts t on d.id = t.id"
        ):
            out[int(r[0])] = {
                "id": int(r[0]), "name": r[1] or "?", "type": int(r[2] or 0),
                "atk": int(r[3] or 0), "dfn": int(r[4] or 0),
                "level": int(r[5] or 0) & 0xFFFF, "race": int(r[6] or 0),
                "desc": r[7] or "", "setcode": int(r[8] or 0),
            }
    finally:
        con.close()
    return out


def load_en_names():
    """英文名 -> id（用于匹配回放里可能出现的英文卡）"""
    import sqlite3
    out = {}
    if not LOCALE_EN.is_file():
        return out
    con = sqlite3.connect(str(LOCALE_EN))
    try:
        for cid, name in con.execute("select id, name from texts"):
            if name:
                out[str(name).strip().lower()] = int(cid)
    finally:
        con.close()
    return out


# ---------------------------------------------------------------- YGOPro 标准 .yrp

# YGOPro ReplayHeader: seed[4] + size + prop_flag + version + flag = 32 bytes
# 之后按 [type(4bytes BE)] + [len(4bytes)] + [data] 分块
# 块类型: REPLAY_PLAYER=0x2, REPLAY_DECK=0x3, REPLAY_PROP=0x5, REPLAY_MESSAGE=0x6

BLOCK_TYPE = {0x2: "player", 0x3: "deck", 0x5: "prop", 0x6: "message"}


def parse_yrp(data: bytes):
    """标准 YGOPro / YGOPro2 的 yrp 回放"""
    res = {"format": "yrp"}
    # 尝试两种头部：YGOPro1（无 magic，32B header）和 YGOPro2（"yrp1" magic）
    magic = data[:4]
    if magic == b"yrp1":
        # YGOPro2/EDOPro 头：magic(4) + version(4) + seed(4) + size(4) + prop_flag(4) + flag(4) = 24
        ver, seed, size, prop, flag = struct.unpack_from("<I4sIII", data, 4)
        res.update({"version": ver, "seed_hex": seed.hex(), "msg_size": size,
                    "prop_flag": prop, "flag": flag})
        cursor = 24
        # YGOPro2 后面直接是 P02/P03/P05/P06 顺序块：len(4) + data
        blocks = []
        while cursor + 4 <= len(data):
            btype, blen = struct.unpack_from("<BI", data, cursor)
            if btype not in BLOCK_TYPE or cursor + 4 + blen > len(data):
                break
            blocks.append((BLOCK_TYPE[btype], data[cursor + 4:cursor + 4 + blen]))
            cursor += 4 + blen
        res["_blocks"] = blocks
        return res

    # 标准 YGOPro1：无 magic，32 字节 ReplayHeader，之后按块的 4 字节长度 + 数据
    try:
        seed = struct.unpack_from("<4I", data, 0)
        size = struct.unpack_from("<I", data, 16)[0]
        prop = struct.unpack_from("<I", data, 20)[0]
        ver = struct.unpack_from("<i", data, 24)[0]
        flag = struct.unpack_from("<i", data, 28)[0]
    except Exception as e:
        return {"format": "?", "error": str(e)}
    res.update({"seed": list(seed), "msg_size": size, "prop_flag": prop,
                "version": ver, "flag": flag})
    cursor = 32
    blocks = []
    # 顺序：P02 (两个名字，各 null-terminated)、P03(牌组)、P05(属性)、P06(消息)
    # P02: 两个 null-terminated 名字
    try:
        end1 = data.index(b"\0", cursor)
        name1 = data[cursor:end1].decode("utf-8", "replace")
        cursor = end1 + 1
        end2 = data.index(b"\0", cursor)
        name2 = data[cursor:end2].decode("utf-8", "replace")
        cursor = end2 + 1
        blocks.append(("player", name1.encode() + b"\0" + name2.encode() + b"\0"))
    except Exception as e:
        log(f"[yrp] 解析玩家名失败：{e}")
    # P03: 牌组 (main_count(4) + side_count(4) + codes)
    try:
        main_n = struct.unpack_from("<I", data, cursor)[0]
        side_n = struct.unpack_from("<I", data, cursor + 4)[0]
        cursor += 8
        main = list(struct.unpack_from(f"<{main_n}I", data, cursor))
        cursor += main_n * 4
        side = list(struct.unpack_from(f"<{side_n}I", data, cursor))
        cursor += side_n * 4
        blocks.append(("deck", struct.pack("<II", main_n, side_n)
                       + b"".join(struct.pack("<I", c) for c in main + side)))
    except Exception as e:
        log(f"[yrp] 解析牌组失败：{e}")
    # P05: 属性（4 字节长度 + 数据）
    try:
        plen = struct.unpack_from("<I", data, cursor)[0]
        cursor += 4
        blocks.append(("prop", data[cursor:cursor + plen]))
        cursor += plen
    except Exception as e:
        log(f"[yrp] 解析属性失败：{e}")
    # P06: 消息流（剩余全部）
    blocks.append(("message", data[cursor:]))
    res["_blocks"] = blocks
    return res


# ---------------------------------------------------------------- 消息流解析

# YGOPro / ocgcore 的消息 ID（gframe/client_analyze.cpp 或网络消息）
# 每条消息: type(1) + 固定/可变参数
# 这里只解析能推断结构的部分，遇到未知跳过

# type -> 参数长度（不含 type 本身）；None 表示变长
MSG_FIXED = {
    33: 1,    # MSG_NEW_TURN       player(1)
    34: 2,    # MSG_NEW_PHASE      phase(2)
    36: 9,    # MSG_SUMMON         card_code(4) + player(1) + loc(1) + seq(1) + desc(2)
    37: 9,    # MSG_SPSUMMON       同上
    38: 9,    # MSG_FLIP_SUMMON    同上
    47: 3,    # MSG_DRAW           player(1) + count(2)
    48: 5,    # MSG_DAMAGE         player(1) + amount(4)
    49: 5,    # MSG_RECOVER        player(1) + amount(4)
    4: 0,     # MSG_START          特殊处理
    5: 2,     # MSG_WIN            player(1) + reason(1)
    3: 0,     # MSG_WAITING
    2: 6,     # MSG_HINT           hint_type(1)+player(1)+data(4)
    8: -1,    # MSG_SELECT_IDLECMD 变长
    9: -1,    # MSG_SELECT_BATTLECMD 变长
}

# card 相关的消息（含 card_code(4)）
CARD_MSGS = {36, 37, 38, 39, 40}


def parse_messages(data: bytes):
    """尽力解析 YGOPro 的网络消息流"""
    events = []
    i = 0
    n = len(data)
    turn = 0
    player_of_turn = 0
    while i < n:
        t = data[i]
        i += 1
        ln = MSG_FIXED.get(t, None)
        if ln is None:
            # 未知消息：无法判断长度，停下（保守）
            events.append({"type": "unknown", "id": t, "offset": i - 1,
                           "note": f"未知消息 type={t}，停止解析（剩余 {n - i} 字节）"})
            break
        if ln < 0:
            # 变长：跳过未知
            events.append({"type": "variable", "id": t, "offset": i - 1})
            # 变长的消息没法安全跳过，保守停
            break
        if i + ln > n:
            events.append({"type": "truncated", "id": t, "offset": i - 1})
            break
        payload = data[i:i + ln]
        i += ln
        ev = {"type": f"msg_{t}", "offset": i - 1}

        if t == 33:            # NEW_TURN
            turn += 1
            player_of_turn = payload[0]
            ev.update({"type": "turn", "turn": turn, "player": payload[0]})
        elif t == 34:          # NEW_PHASE
            phase = struct.unpack("<H", payload)[0]
            ev.update({"type": "phase", "phase": phase,
                       "phase_name": {1: "抽卡", 2: "准备", 4: "主要", 8: "战斗",
                                       16: "主要2", 64: "结束"}.get(phase, f"阶段{phase}")})
        elif t in (36, 37, 38):  # SUMMON / SPSUMMON / FLIP_SUMMON
            code = struct.unpack_from("<I", payload, 0)[0]
            player = payload[4]
            loc = payload[5]
            seq = payload[6]
            desc = struct.unpack_from("<H", payload, 7)[0] if ln >= 9 else 0
            ev.update({"type": "summon", "card_id": code, "player": player,
                       "location": loc, "sequence": seq, "desc": desc,
                       "kind": {36: "召唤", 37: "特殊召唤", 38: "反转召唤"}[t]})
        elif t == 47:          # DRAW
            player = payload[0]
            cnt = struct.unpack_from("<H", payload, 1)[0]
            ev.update({"type": "draw", "player": player, "count": cnt})
        elif t == 48:          # DAMAGE
            ev.update({"type": "damage", "player": payload[0],
                       "amount": struct.unpack_from("<I", payload, 1)[0]})
        elif t == 49:          # RECOVER
            ev.update({"type": "recover", "player": payload[0],
                       "amount": struct.unpack_from("<I", payload, 1)[0]})
        elif t == 5:           # WIN
            ev.update({"type": "win", "player": payload[0], "reason": payload[1]})
        elif t == 4:           # START
            ev.update({"type": "start"})
        events.append(ev)
    return events


# ---------------------------------------------------------------- EDOPro yrp3d（尽力）

def parse_yrp3d(data: bytes):
    """EDOPro 的 yrp3d：自定义格式，尝试启发式"""
    res = {"format": "yrp3d", "size": len(data)}
    # EDOPro 的头部没公开文档，跳过魔数，找 "yrp1" 或直接找消息流特征
    # 有可能内部是 zlib，再嵌套 yrp 格式
    import zlib
    for off in range(0, min(64, len(data) - 8)):
        try:
            out = zlib.decompress(data[off:])
            log(f"[yrp3d] zlib 从 offset={off} 解压出 {len(out)} 字节")
            sub = parse_yrp(out)
            if sub.get("_blocks"):
                res.update(sub)
                return res
        except Exception:
            pass
    res["error"] = "无法识别 EDOPro yrp3d 格式"
    return res


# ---------------------------------------------------------------- 组装


def analyze_replay(path: Path):
    data = path.read_bytes()
    head = data[:4]
    if head == b"yrp1":
        res = parse_yrp(data)
    elif data[:2] == b"e6" or b"\x2a\x00\x00\x00" in data[:8]:
        res = parse_yrp3d(data)
    else:
        res = parse_yrp(data)

    blocks = res.pop("_blocks", [])
    names = load_names()
    events, deck_main, deck_side, players = [], [], [], []

    for (kind, payload) in blocks:
        if kind == "player":
            parts = payload.split(b"\0")
            players = [p.decode("utf-8", "replace") for p in parts if p]
        elif kind == "deck":
            main_n, side_n = struct.unpack_from("<II", payload, 0)
            main = list(struct.unpack_from(f"<{main_n}I", payload, 8))
            side = list(struct.unpack_from(f"<{side_n}I", payload, 8 + main_n * 4))
            deck_main = main
            deck_side = side
        elif kind == "message":
            events = parse_messages(payload)

    # 卡牌信息丰富
    deck_cards = []
    for cid in deck_main:
        c = names.get(cid, {"id": cid, "name": f"#{cid}", "type": 0, "setcode": 0,
                            "desc": "", "atk": 0, "dfn": 0, "level": 0, "race": 0})
        deck_cards.append(c)

    for ev in events:
        if "card_id" in ev:
            c = names.get(ev["card_id"])
            if c:
                ev["card"] = {"name": c["name"], "type": c["type"]}

    return {
        "meta": {
            "file": str(path),
            "name": path.stem,
            "analyzed": int(time.time() * 1000),
            "analyzed_text": time.strftime("%Y-%m-%d %H:%M:%S"),
            "players": players,
            "deck_count": len(deck_main),
            "side_count": len(deck_side),
            "event_count": len(events),
            **{k: v for k, v in res.items() if not k.startswith("_")},
        },
        "deck": deck_cards,
        "side": [names.get(cid, {"id": cid, "name": f"#{cid}"}) for cid in deck_side],
        "events": events,
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("file", type=Path)
    ap.add_argument("--out", type=Path, default=None)
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args()
    if not a.file.is_file():
        ap.error("文件不存在")
    res = analyze_replay(a.file)
    out = a.out
    if out is None:
        OUT_DIR.mkdir(parents=True, exist_ok=True)
        out = OUT_DIR / "last.json"
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(res, ensure_ascii=False, indent=1), encoding="utf-8")
    log(f"[out] {out}")
    if a.json:
        print(json.dumps(res, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
