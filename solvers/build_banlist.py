#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
build_banlist.py — 从 YGOPro2 的 lflist.conf 解析禁卡表

lflist.conf 结构：
    #[2026.4][2026.2 TCG]...        表名清单（从新到旧）
    !2026.4                         一张表的开头
    20292186 0 --カード名            0=禁止 1=限制 2=准限制 3=无限制

只取第一张表（YGOPro 里排在最前面的就是最新表）。

输出：
    data/banlist.json   {meta:{name,total,...}, forbidden:[], limited:[], semi:[]}
    data/banlist.js     window.__YGOBAN__ = {...}   （file:// 兜底）
"""

import json
import os
import re
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent  # 项目根（脚本在 solvers/ 下）
DATA = ROOT / "data"

DEFAULT_CONF = Path(
    "/Users/apple/Library/Application Support/MyCardLibrary/ygopro2/config/lflist.conf"
)


def find_conf() -> Path:
    if len(sys.argv) > 1:
        p = Path(sys.argv[1]).expanduser()
        if p.is_file():
            return p
        print(f"[warn] 指定路径不存在：{p}")
    if DEFAULT_CONF.is_file():
        return DEFAULT_CONF
    # 兜底：在 MyCardLibrary 下找
    base = Path.home() / "Library" / "Application Support" / "MyCardLibrary"
    if base.is_dir():
        for p in base.rglob("lflist.conf"):
            return p
    raise SystemExit("找不到 lflist.conf，请把路径作为第一个参数传入")


def parse(conf: Path):
    """返回 (表名, {id: 0|1|2})"""
    name = None
    out: dict[int, int] = {}
    rx_line = re.compile(r"^(\d+)\s+([0-3])\b")
    with conf.open(encoding="utf-8", errors="replace") as f:
        for raw in f:
            line = raw.strip()
            if not line or line.startswith("#"):
                continue
            if line.startswith("!"):
                if name is not None:
                    break            # 只看第一张表
                name = line[1:].strip()
                continue
            if name is None:
                continue
            m = rx_line.match(line)
            if not m:
                continue
            cid, limit = int(m.group(1)), int(m.group(2))
            if limit < 3:
                out[cid] = limit
    return name or "unknown", out


def main():
    conf = find_conf()
    print(f"[1/3] 读取 {conf}")
    name, limits = parse(conf)
    forbidden = sorted(i for i, v in limits.items() if v == 0)
    limited = sorted(i for i, v in limits.items() if v == 1)
    semi = sorted(i for i, v in limits.items() if v == 2)
    print(f"      表名 {name}")
    print(f"      禁止 {len(forbidden)} / 限制 {len(limited)} / 准限制 {len(semi)}")

    # 与本地卡片索引对照，排除库里没有的 id
    cards_json = DATA / "cards.json"
    known = None
    if cards_json.is_file():
        try:
            with cards_json.open(encoding="utf-8") as f:
                aj = json.load(f)
            rows = aj.get("rows") if isinstance(aj, dict) else aj
            known = {r[0] for r in rows if r}
            print(f"      本地索引 {len(known):,} 张")
        except Exception as e:
            print(f"      [warn] 读取 cards.json 失败：{e}")

    def keep(lst):
        if known is None:
            return lst
        return [i for i in lst if i in known]

    payload = {
        "meta": {
            "name": name,
            "generated": int(time.time() * 1000),
            "generatedText": time.strftime("%Y-%m-%d %H:%M:%S"),
            "source": str(conf),
            "total": {"forbidden": len(forbidden), "limited": len(limited), "semi": len(semi)},
            "missing": {
                "forbidden": len(forbidden) - len(keep(forbidden)),
                "limited": len(limited) - len(keep(limited)),
                "semi": len(semi) - len(keep(semi)),
            },
        },
        "forbidden": keep(forbidden),
        "limited": keep(limited),
        "semi": keep(semi),
    }

    DATA.mkdir(parents=True, exist_ok=True)
    js = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
    (DATA / "banlist.json").write_text(js, encoding="utf-8")
    (DATA / "banlist.js").write_text("window.__YGOBAN__=" + js + ";\n", encoding="utf-8")
    print(f"[2/3] 写入 data/banlist.json ({len(js.encode('utf-8')):,} 字节)")
    print(f"[3/3] 写入 data/banlist.js")
    print("完成。")


if __name__ == "__main__":
    main()
