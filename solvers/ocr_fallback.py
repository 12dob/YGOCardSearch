#!/usr/bin/env python3
"""
YGOCardSearch — OCR 兜底
================================================================
⚠️ 先说结论：在本项目实测中，对现有 YGOPro2 中文卡图做 OCR 的识别质量
   不足以作为主数据源（装饰性字体 + 小字号，中文识别基本是乱码）。
   所以主数据源始终是 cards.cdb。

   这个脚本只处理一种情况：**卡图目录里出现了 CDB 里没有的卡**
   （版本更新、自制卡、新卡包），这时 OCR 是唯一能自动提取信息的路径。
   输出是"候选值"，必须人工核对后再并入。

用法:
  python3 ocr_fallback.py                     # 找有图无数据的卡并 OCR
  python3 ocr_fallback.py --verify 20         # 随机抽 20 张，比对 OCR 与 CDB
  python3 ocr_fallback.py --ids 12345678      # 只处理指定 id
"""
from __future__ import annotations

import argparse
import json
import random
import re
import shutil
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent.parent  # 项目根（脚本在 solvers/ 下）
DEFAULT_PICS = Path.home() / "Library/Application Support/MyCardLibrary/ygopro2/picture/card"
DATA = HERE / "data/cards.json"

# 卡图是 400x580。比例按此裁剪。
# 实测：卡名区放大 3 倍 + psm 7 是唯一还能出点字的位置。
REGIONS = {
    "name": (18, 0, 62, 400),      # top, left, h, w
    "statline": (505, 0, 40, 400),  # 底部 ATK/DEF 行
}


def have_tesseract() -> bool:
    return shutil.which("tesseract") is not None


def crop(src: Path, top: int, left: int, h: int, w: int, out: Path, scale: int = 3) -> bool:
    try:
        subprocess.run(["sips", "-c", str(h), str(w), "--cropOffset", str(top), str(left),
                        str(src), "--out", str(out)],
                       check=True, capture_output=True)
        if scale > 1:
            subprocess.run(["sips", "-Z", str(w * scale), str(out), "--out", str(out)],
                           check=True, capture_output=True)
        return True
    except Exception:
        return False


def ocr(img: Path, lang="chi_sim", psm="6") -> str:
    try:
        r = subprocess.run(["tesseract", str(img), "-", "-l", lang, "--psm", psm],
                           capture_output=True, text=True, timeout=25)
        return r.stdout.strip()
    except Exception:
        return ""


def load_index() -> dict:
    if not DATA.is_file():
        sys.exit("[x] 先运行 build_data.py")
    d = json.loads(DATA.read_text(encoding="utf-8"))
    cols = d["meta"]["cols"]
    ix = {c: i for i, c in enumerate(cols)}
    return {r[ix["id"]]: r for r in d["rows"]}, ix


def extract(pic: Path) -> dict:
    """多区域多参数 OCR，取最长的中文结果作为卡名候选"""
    tmp = Path("/tmp/_ygo_ocr")
    tmp.mkdir(exist_ok=True)
    best_name, best_raw = "", ""
    top, left, h, w = REGIONS["name"]
    crop(pic, top, left, h, w, tmp / "n.png")
    for psm in ("7", "6", "8"):
        for lang in ("chi_sim", "chi_sim+eng"):
            t = ocr(tmp / "n.png", lang, psm)
            han = len(re.findall(r"[\u4e00-\u9fff]", t))
            if han > len(re.findall(r"[\u4e00-\u9fff]", best_name)):
                best_name = t.replace("\n", "").strip()
    raw = ocr(pic)
    if len(raw) > len(best_raw):
        best_raw = raw
    return {"name_candidate": best_name, "raw_sample": best_raw[:280]}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--pics", type=Path, default=DEFAULT_PICS)
    ap.add_argument("--ids", nargs="*", type=int)
    ap.add_argument("--verify", type=int, default=0, metavar="N")
    ap.add_argument("--out", type=Path, default=HERE / "ocr_candidates.json")
    a = ap.parse_args()

    if not have_tesseract():
        sys.exit("[x] 没装 tesseract：brew install tesseract tesseract-lang")

    idx, ix = load_index()

    pic_ids = set()
    for e in a.pics.iterdir():
        if e.suffix.lower() in (".jpg", ".jpeg", ".png") and e.stem.isdigit():
            pic_ids.add(int(e.stem))

    if a.ids:
        targets = [i for i in a.ids if i in pic_ids]
    elif a.verify:
        pool = sorted(pic_ids & set(idx))
        targets = random.sample(pool, min(a.verify, len(pool)))
    else:
        targets = sorted(pic_ids - set(idx))
        if not targets:
            print(f"[✓] 卡图 {len(pic_ids):,} 张，全部已在索引中，没有需要 OCR 兜底的卡。")
            return 0
        print(f"[i] 发现 {len(targets)} 张有卡图但无数据的卡")

    results = []
    for n, cid in enumerate(targets, 1):
        pic = next(p for p in a.pics.iterdir()
                   if p.stem == str(cid) and p.suffix.lower() in (".jpg", ".jpeg", ".png"))
        info = extract(pic)
        row = {"id": cid, **info}
        if a.verify and cid in idx:
            row["db_name"] = idx[cid][ix["name"]]
        results.append(row)
        print(f"  [{n}/{len(targets)}] {cid}  OCR={info['name_candidate'][:26]!r}"
              + (f"  DB={row.get('db_name','')!r}" if a.verify else ""))
        sys.stdout.flush()

    if a.verify:
        same = sum(1 for r in results
                   if r.get("db_name") and r["name_candidate"]
                   and (r["db_name"] in r["name_candidate"] or r["name_candidate"] in r["db_name"]))
        got = sum(1 for r in results if r["name_candidate"])
        print(f"\n[结果] 抽 {len(results)} 张：出字 {got} 张，与 CDB 一致 {same} 张"
              f"（一致率 {same / max(1, len(results)) * 100:.0f}%）")
        print("       这就是为什么不拿 OCR 当主数据源。")
        return 0

    a.out.write_text(json.dumps(results, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"\n[✓] 候选写入 {a.out}")
    print("    这些是 OCR 猜测值，务必人工核对后再并入。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
