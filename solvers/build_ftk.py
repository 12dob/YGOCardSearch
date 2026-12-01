#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
build_ftk.py — FTK 视频拆解

把一段游戏王视频拆成「出现了哪些卡 + 按什么顺序展开」。

流程（对应两条匹配线）：
  1. ffmpeg 抽帧（场景切换 + 固定间隔兜底）
  2. Vision OCR 拿到每一帧的文字块
  3. 【语句匹配】OCR 文本 → 卡名库（子串字典 + 编辑距离兜底）
  4. 【图片匹配】OCR 没认出来的帧，裁卡图区域算 dHash，与卡库比汉明距离
  5. 汇总成卡组 + 时间轴

用法:
  python3 build_ftk.py VIDEO                       # 分析，输出 data/ftk/last.json
  python3 build_ftk.py VIDEO --out x.json
  python3 build_ftk.py --hash-index                # 只重建卡图哈希索引
  python3 build_ftk.py VIDEO --json                # 结果直接打印到 stdout
"""
from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent.parent  # 项目根（脚本在 solvers/ 下）
DATA = HERE / "data"
TOOLS = HERE / "tools"
FTK_DIR = DATA / "ftk"
HASH_FILE = DATA / "cardhash.json"
HASH8_FILE = DATA / "cardhash8.json"
# 多语言卡名（同一张卡在不同语种库里的名字），用于识别英文/日文视频
LOCALE_ROOT = Path("/Users/apple/Library/Application Support/MyCardLibrary/ygopro/locales")
ALT_LANGS = ("en-US", "ja-JP", "en-US_mdpro3")

DEFAULT_PICS = Path("/Users/apple/Library/Application Support/MyCardLibrary/ygopro2/picture/card")

# ---------------------------------------------------------------- 基础工具


def run(cmd, **kw):
    return subprocess.run(cmd, capture_output=True, text=True, **kw)


def log(msg):
    print(msg, file=sys.stderr, flush=True)


def load_cards():
    with (DATA / "cards.json").open(encoding="utf-8") as f:
        j = json.load(f)
    meta = j.get("meta") or {}
    rows = j["rows"]
    cards = []
    for r in rows:
        cards.append({
            "id": r[0], "name": r[1], "type": r[2],
            "desc": r[9] if len(r) > 9 else "",
            "series": r[12] if len(r) > 12 else [],
        })
    pics = Path(meta.get("source", {}).get("pics") or DEFAULT_PICS)
    return cards, pics


# ---------------------------------------------------------------- 卡图哈希


def dhash(path: Path, size: int = 16) -> int | None:
    """差值哈希：缩成 (size+1)×size 灰度，比较横向相邻像素"""
    try:
        from PIL import Image
    except ImportError:
        raise SystemExit("需要 Pillow：python3 -m venv .venv && .venv/bin/pip install Pillow")
    try:
        im = Image.open(path).convert("L").resize((size + 1, size), Image.LANCZOS)
    except Exception:
        return None
    px = list(im.getdata())
    bits = 0
    w = size + 1
    for row in range(size):
        base = row * w
        for col in range(size):
            bits = (bits << 1) | (1 if px[base + col] > px[base + col + 1] else 0)
    return bits


def build_hash_index(pics: Path, cards, force=False):
    """给卡库建 dHash 索引，缓存到 data/cardhash.json"""
    if HASH_FILE.is_file() and not force:
        try:
            j = json.loads(HASH_FILE.read_text(encoding="utf-8"))
            if j.get("n") and len(j.get("h", {})) > 1000:
                return {int(k): int(v, 16) for k, v in j["h"].items()}
        except Exception:
            pass

    log(f"[hash] 建立卡图哈希索引（{len(cards)} 张）…")
    out = {}
    t0 = time.time()
    for i, c in enumerate(cards):
        p = pics / f"{c['id']}.jpg"
        if not p.is_file():
            p = pics / f"{c['id']}.png"
        if not p.is_file():
            continue
        h = dhash(p)
        if h is not None:
            out[c["id"]] = h
        if (i + 1) % 2000 == 0:
            log(f"       {i + 1}/{len(cards)}  {time.time() - t0:.1f}s")
    HASH_FILE.write_text(json.dumps(
        {"n": len(out), "size": 16, "h": {str(k): format(v, "x") for k, v in out.items()}},
        ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    log(f"[hash] 完成 {len(out)} 张，{time.time() - t0:.1f}s")
    _build_hash8(pics, cards)
    return out


# ---------------------------------------------------------------- 卡名匹配

PUNCT = re.compile(r"[\s\u3000·・,，.。:：;；!！?？\"'“”‘’()（）\[\]【】<>《》「」『』/\\|+\-_=*~`^]+")
FULLWIDTH = {chr(0xFF01 + i): chr(0x21 + i) for i in range(94)}


def norm(s: str) -> str:
    s = str(s or "")
    s = "".join(FULLWIDTH.get(ch, ch) for ch in s)
    return PUNCT.sub("", s).lower()


def load_alt_names():
    """从 locales/*/cards.cdb 读出英文/日文卡名 → 主库 id"""
    import sqlite3
    out = {}
    for lang in ALT_LANGS:
        p = LOCALE_ROOT / lang / "cards.cdb"
        if not p.is_file():
            continue
        try:
            con = sqlite3.connect(str(p))
            for cid, name in con.execute("select id,name from texts"):
                if not name:
                    continue
                n = norm(name)
                if len(n) < 3:
                    continue
                out.setdefault(n, int(cid))
            con.close()
            log(f"[names] {lang}: {len(out)} 条外文卡名")
        except Exception as e:
            log(f"[names] {lang} 读取失败：{e}")
    return out


class NameMatcher:
    """卡名匹配：子串全查字典（O(1) 每次）+ 编辑距离兜底

    卡名库同时收录中文（主库）和 en-US / ja-JP 名——真实视频里
    卡牌语言常常是英文或日文，只认中文名会全部落空。
    """

    def __init__(self, cards, alt_names=None):
        self.by_norm = {}
        self.names = []
        for c in cards:
            n = norm(c["name"])
            if len(n) < 2:
                continue
            self.by_norm.setdefault(n, c["id"])
            self.names.append((n, c["id"]))
        # 外文名 → 同一个 id
        for n, cid in (alt_names or {}).items():
            self.by_norm.setdefault(n, cid)
        self.max_len = max((len(n) for n in self.by_norm), default=8)
        self.min_len = 2

    def match_line(self, text: str, max_hits: int = 3):
        """一行 OCR 文本里能捞出哪些卡名。返回 [(cid, matched_len, exact)]"""
        s = norm(text)
        if not s:
            return []
        hits = {}
        n = len(s)
        # 长名优先，命中后把覆盖区间吃掉，避免「青眼白龙」又匹配出「白龙」
        covered = [False] * n
        for L in range(min(self.max_len, n), self.min_len - 1, -1):
            for i in range(0, n - L + 1):
                if any(covered[i:i + L]):
                    continue
                sub = s[i:i + L]
                cid = self.by_norm.get(sub)
                if cid is None:
                    continue
                if cid in hits:
                    continue
                hits[cid] = (L, L == n)
                for k in range(i, i + L):
                    covered[k] = True
                if len(hits) >= max_hits:
                    return [(c, l, e) for c, (l, e) in hits.items()]
        return [(c, l, e) for c, (l, e) in hits.items()]

    def fuzzy(self, text: str, cutoff: float = 0.78):
        """整行当卡名做模糊匹配（OCR 有错字时用）"""
        import difflib
        s = norm(text)
        if not (2 <= len(s) <= self.max_len + 2):
            return None
        best, best_ratio = None, 0.0
        for n, cid in self.names:
            if abs(len(n) - len(s)) > 2:
                continue
            r = difflib.SequenceMatcher(None, s, n).ratio()
            if r > best_ratio:
                best, best_ratio = cid, r
        return best if best_ratio >= cutoff else None


# ---------------------------------------------------------------- 抽帧


def probe(video: Path):
    r = run(["ffprobe", "-v", "error", "-select_streams", "v:0",
             "-show_entries", "format=duration:stream=width,height,r_frame_rate",
             "-of", "json", str(video)])
    try:
        j = json.loads(r.stdout)
        st = (j.get("streams") or [{}])[0]
        dur = float(j.get("format", {}).get("duration") or 0)
        return {"duration": dur, "w": st.get("width"), "h": st.get("height"),
                "fps": st.get("r_frame_rate")}
    except Exception:
        return {"duration": 0, "w": None, "h": None, "fps": None}


def extract_frames(video: Path, outdir: Path, fps: float = 0.5, scene: float = 0.32, width: int = 0):
    """固定间隔抽帧（相机拍屏时场景检测很不稳，固定间隔更可靠）"""
    outdir.mkdir(parents=True, exist_ok=True)
    # 注意：作为参数数组传递时不能带 shell 引号；filter 里的逗号要转义
    # width=0 表示不缩放，保留原始分辨率（高清源里卡片像素多，缩到 1280 会丢细节）
    if width <= 0:
        width = 3200
    vf = f"fps={fps},scale=min({width}\\,iw):-2"
    cmd = ["ffmpeg", "-hide_banner", "-loglevel", "error", "-i", str(video),
           "-vf", vf, "-fps_mode", "vfr", str(outdir / "f%05d.jpg")]
    t0 = time.time()
    r = run(cmd)
    if r.returncode != 0:
        log(f"[frames] ffmpeg 失败：{(r.stderr or '').strip()[:300]}")
    files = sorted(outdir.glob("f*.jpg"))
    log(f"[frames] 抽帧 {len(files)} 张，{time.time() - t0:.1f}s")
    return files


# ---------------------------------------------------------------- OCR


def ensure_ocr_bin():
    src = TOOLS / "ftk_ocr.swift"
    binp = TOOLS / "ftk_ocr"
    if binp.is_file() and binp.stat().st_mtime >= src.stat().st_mtime:
        return binp
    if not src.is_file():
        raise SystemExit(f"缺少 {src}")
    log("[ocr] 首次编译 Vision OCR 工具…")
    r = run(["swiftc", "-O", str(src), "-o", str(binp)])
    if not binp.is_file():
        raise SystemExit("swiftc 编译失败：" + (r.stderr or "")[:400])
    return binp


def ocr_batch(files, chunk=24):
    binp = ensure_ocr_bin()
    out = []
    for i in range(0, len(files), chunk):
        part = files[i:i + chunk]
        r = run([str(binp)] + [str(p) for p in part])
        if r.returncode != 0 or not r.stdout.strip():
            log(f"[ocr] 批次失败：{r.stderr[:200]}")
            continue
        try:
            out.extend(json.loads(r.stdout))
        except Exception as e:
            log(f"[ocr] 解析失败：{e}")
        log(f"[ocr] {min(i + chunk, len(files))}/{len(files)}")
    return out


# ---------------------------------------------------------------- 图片兜底


def _frame_dhash(im_gray, size=16):
    """对 PIL 灰度图算 dHash（与卡图同算法）"""
    from PIL import Image
    im = im_gray.resize((size + 1, size), Image.LANCZOS)
    a = np.asarray(im, dtype=np.int16)
    bits = (a[:, 1:] > a[:, :-1]).flatten()
    out = 0
    for b in bits:
        out = (out << 1) | int(b)
    return out


_HASH_ARR = None   # (ids, blocks[N,4]) 缓存
_U64 = 0xFFFFFFFFFFFFFFFF


def _hash_arrays(hash_index):
    """把 256 位 dHash 拆成 4 个 uint64 块，numpy 不支持超 64 位整数"""
    global _HASH_ARR
    if _HASH_ARR is not None and len(_HASH_ARR[0]) == len(hash_index):
        return _HASH_ARR
    n = len(hash_index)
    ids = np.fromiter(hash_index.keys(), dtype=np.int64, count=n)
    blocks = np.zeros((n, 4), dtype=np.uint64)
    for i, h in enumerate(hash_index.values()):
        for k in range(4):
            blocks[i, k] = (h >> (64 * k)) & _U64
    _HASH_ARR = (ids, blocks)
    return _HASH_ARR


def _frame_hash_blocks(im_gray, size=16):
    """对 PIL 灰度图算 dHash，返回 4 个 uint64 块（与卡图同算法、同顺序）"""
    from PIL import Image
    im = im_gray.resize((size + 1, size), Image.LANCZOS)
    a = np.asarray(im, dtype=np.int16)
    bits = (a[:, :-1] > a[:, 1:]).flatten()          # 左 > 右，与 dhash() 同向
    blocks = np.zeros(4, dtype=np.uint64)
    for i in range(4):
        v = np.uint64(0)
        # 与 _hash_arrays 的拆块顺序对齐：blocks[0] = 最低 64 位
        seg = bits[(3 - i) * 64:(4 - i) * 64]
        for b in seg:
            v = np.uint64((int(v) << 1) | int(b))
        blocks[i] = v
    return blocks



def _build_hash8(pics: Path, cards):
    """8x8 粗哈希索引（64 位）：滑窗粗筛用，比 16x16 更能容忍位置偏差"""
    if HASH8_FILE.is_file():
        try:
            j = json.loads(HASH8_FILE.read_text(encoding="utf-8"))
            if len(j) > 1000:
                return {int(k): int(v, 16) for k, v in j.items()}
        except Exception:
            pass
    from PIL import Image
    log("[hash8] 建立 8x8 粗哈希索引…")
    out = {}
    t0 = time.time()
    for i, c in enumerate(cards):
        p = pics / f"{c['id']}.jpg"
        if not p.is_file():
            p = pics / f"{c['id']}.png"
        if not p.is_file():
            continue
        try:
            im = Image.open(p).convert("L").resize((9, 8), Image.LANCZOS)
        except Exception:
            continue
        a = np.asarray(im, dtype=np.int16)
        bits = (a[:, :-1] > a[:, 1:]).flatten()
        v = 0
        for b in bits:
            v = (v << 1) | int(b)
        out[c["id"]] = v
        if (i + 1) % 5000 == 0:
            log(f"        {i + 1}/{len(cards)}  {time.time() - t0:.0f}s")
    HASH8_FILE.write_text(json.dumps(
        {str(k): format(v, "x") for k, v in out.items()},
        ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    log(f"[hash8] 完成 {len(out)} 张，{time.time() - t0:.0f}s")
    return out


_H8_ARR = None


def _h8_arrays(pics: Path, cards):
    global _H8_ARR
    if _H8_ARR is not None:
        return _H8_ARR
    h8 = _build_hash8(pics, cards)
    ids = np.fromiter(h8.keys(), dtype=np.int64, count=len(h8))
    vals = np.fromiter(h8.values(), dtype=np.uint64, count=len(h8))
    _H8_ARR = (ids, vals)
    return _H8_ARR


def _dhash_n(im_gray, n):
    from PIL import Image
    im = im_gray.resize((n + 1, n), Image.LANCZOS)
    a = np.asarray(im, dtype=np.int16)
    bits = (a[:, :-1] > a[:, 1:]).flatten()
    v = 0
    for b in bits:
        v = (v << 1) | int(b)
    return v


def _refine_box(im, x0, y0, cw, ch, ref8, span=16, wspan=24, step=3):
    """围绕候选框微调位置/尺寸，找回最贴合卡片的那个框"""
    W, H = im.size
    best = None
    for dw in range(-wspan, wspan + 1, 4):
        w2 = cw + dw
        if w2 < 80:
            continue
        h2 = int(w2 * 580 / 400)
        for dx in range(-span, span + 1, step):
            for dy in range(-span, span + 1, step):
                X, Y = x0 + dx, y0 + dy
                if X < 2 or Y < 2 or X + w2 >= W or Y + h2 >= H:
                    continue
                d = int(np.bitwise_count(ref8 ^ np.uint64(_dhash_n(im.crop((X, Y, X + w2, Y + h2)), 8))))
                if best is None or d < best[0]:
                    best = (d, X, Y, w2, h2)
    return best


def image_match(frame: Path, hash_index: dict, topn: int = 2, max_dist: int = 60,
                pics: Path = None, cards=None):
    """图片相似度兜底：边缘定位候选框 → 8x8 粗哈希筛 → 局部精调 → 16x16 确认

    纯滑窗哈希对齐要求太苛刻（差 8px 就废），所以分三步：
      1. 用「四条边的最小梯度」找像卡片的矩形（比例约束 400:580）
      2. 每个候选框算 8x8 哈希，与全库比，取最小的几个
      3. 对这几个候选做 ±16px / ±24px 宽度的局部精调，8x8 距离 <=6 才算数
    """
    from PIL import Image

    try:
        im = Image.open(frame).convert("L")
    except Exception:
        return []
    W, H = im.size
    a = np.asarray(im, dtype=np.float32)
    gx = np.abs(np.diff(a, axis=1))
    gy = np.abs(np.diff(a, axis=0))

    def edge_min(x0, y0, x1, y1, pad=3):
        x0c, x1c = max(0, x0), min(W - 2, x1)
        y0c, y1c = max(0, y0), min(H - 2, y1)
        if x1c - x0c < 60 or y1c - y0c < 80:
            return 0.0
        l = gx[y0c:y1c, max(0, x0c - pad):x0c + pad + 1].mean()
        r = gx[y0c:y1c, max(0, x1c - pad):x1c + pad + 1].mean()
        t = gy[max(0, y0c - pad):y0c + pad + 1, x0c:x1c].mean()
        b = gy[max(0, y1c - pad):y1c + pad + 1, x0c:x1c].mean()
        return float(min(l, r, t, b))       # 四条边都得像边框

    # 1) 边缘候选
    cands = []
    for fw in np.arange(0.10, 0.32, 0.015):
        cw = int(W * fw)
        ch = int(cw * 580 / 400)
        if ch > H * 0.98:
            continue
        for fx in np.arange(0.18, 0.82, 0.02):
            for fy in np.arange(0.06, 0.74, 0.02):
                x0, y0 = int(W * fx), int(H * fy)
                if x0 + cw > W or y0 + ch > H:
                    continue
                s = edge_min(x0, y0, x0 + cw, y0 + ch)
                if s > 4.0:
                    cands.append((s, x0, y0, cw, ch))
    if not cands:
        return []
    cands.sort(reverse=True)
    cands = cands[:40]

    # 2) 8x8 粗筛
    if pics is None or cards is None:
        return []
    h8ids, h8vals = _h8_arrays(pics, cards)
    scored = []
    for (s, x0, y0, cw, ch) in cands:
        v = np.uint64(_dhash_n(im.crop((x0, y0, x0 + cw, y0 + ch)), 8))
        d = np.bitwise_count(h8vals ^ v)
        i = int(np.argmin(d))
        scored.append((int(d[i]), int(h8ids[i]), s, x0, y0, cw, ch))
    scored.sort()
    scored = [x for x in scored if x[0] <= 18][:4]
    if not scored:
        return []

    # 3) 局部精调 + 16x16 全库确认
    ids16, blk16 = _hash_arrays(hash_index)
    out = []
    for (d8, cid, s, x0, y0, cw, ch) in scored:
        ref8 = np.uint64(next(v for i, v in zip(h8ids, h8vals) if int(i) == cid))
        r = _refine_box(im, x0, y0, cw, ch, ref8)
        if not r or r[0] > 6:
            continue
        _, X, Y, W2, H2 = r
        crop = im.crop((X, Y, X + W2, Y + H2)).resize((400, 580), Image.LANCZOS)
        h16 = _frame_hash_blocks(crop)
        d16 = np.bitwise_count(blk16 ^ h16).sum(axis=1)
        j = int(np.argmin(d16))
        out.append((int(ids16[j]), int(d16[j]), r[0], (X, Y, W2, H2)))

    if not out:
        return []
    out.sort(key=lambda x: x[1])
    seen, res = set(), []
    for cid, d16, d8, box in out:
        if cid in seen:
            continue
        seen.add(cid)
        res.append((cid, d16))
        if len(res) >= topn:
            break
    return res


# ---------------------------------------------------------------- 主流程


def analyze(video: Path, fps=0.5, scene=0.32, use_image=True, keep_frames=False):
    cards, pics = load_cards()
    by_id = {c["id"]: c for c in cards}
    matcher = NameMatcher(cards, load_alt_names())
    info = probe(video)
    log(f"[probe] {video.name}  {info['duration']:.1f}s  {info['w']}x{info['h']}")

    tmp = Path(tempfile.mkdtemp(prefix="ftk_"))
    try:
        frames = extract_frames(video, tmp, fps=fps, scene=scene)
        if not frames:
            raise SystemExit("抽帧失败，检查视频是否可读")

        # 每帧的相对时间（按文件顺序近似均匀分布；ffmpeg 的 fps 滤镜按时间轴出帧）
        dur = info["duration"] or len(frames)
        times = [round(dur * i / max(1, len(frames) - 1), 2) for i in range(len(frames))]

        ocr_res = ocr_batch(frames)
        ocr_by_file = {Path(o.get("file", "")).name: o for o in ocr_res}

        seen = {}          # cid -> {count, first, frames:[t], via}
        timeline = []      # [{t, cards:[cid]}]
        hash_index = None

        for idx, f in enumerate(frames):
            t = times[idx]
            o = ocr_by_file.get(f.name) or {}
            lines = o.get("lines") or []
            hits = {}      # cid -> 权重
            for ln in lines:
                txt = ln.get("text") or ""
                conf = float(ln.get("conf") or 0)
                # 语句匹配
                for cid, mlen, exact in matcher.match_line(txt):
                    w = 1.0 * conf + 0.35 * (mlen / 6) + (0.5 if exact else 0)
                    hits[cid] = max(hits.get(cid, 0), w)
                # 整行模糊兜底
                if not any(True for _ in matcher.match_line(txt)) and len(txt) <= 14:
                    cid = matcher.fuzzy(txt)
                    if cid:
                        hits[cid] = max(hits.get(cid, 0), 0.6 * conf)

            via = "text"
            # 图片匹配兜底：这帧文本一个都没认出来
            if not hits and use_image:
                if hash_index is None:
                    hash_index = build_hash_index(pics, cards)
                for cid, dist in image_match(f, hash_index, topn=2, pics=pics, cards=cards):
                    hits[cid] = max(hits.get(cid, 0), 1.2 - dist / 40.0)
                if hits:
                    via = "image"

            if not hits:
                continue
            # 单帧最多记 8 张，按权重取
            top = sorted(hits.items(), key=lambda x: -x[1])[:8]
            timeline.append({"t": t, "cards": [c for c, _ in top], "via": via})
            for cid, w in top:
                e = seen.setdefault(cid, {"count": 0, "first": t, "last": t, "maxw": 0, "via": via})
                e["count"] += 1
                e["last"] = t
                e["maxw"] = max(e["maxw"], w)
                if via == "image":
                    e["via"] = "image"

        # 汇总
        items = []
        for cid, e in seen.items():
            c = by_id.get(cid)
            if not c:
                continue
            items.append({
                "id": cid, "name": c["name"], "type": c["type"],
                "series": c.get("series") or [],
                "count": e["count"], "first": e["first"], "last": e["last"],
                "score": round(e["maxw"], 3), "via": e["via"],
            })
        items.sort(key=lambda x: (-x["count"], x["first"]))

        result = {
            "meta": {
                "video": str(video),
                "name": video.stem,
                "duration": round(dur, 2),
                "frames": len(frames),
                "analyzed": int(time.time() * 1000),
                "fps": fps, "scene": scene,
            },
            "cards": items,
            "timeline": timeline,
        }
        return result
    finally:
        if keep_frames:
            log(f"[frames] 保留在 {tmp}")
        else:
            shutil.rmtree(tmp, ignore_errors=True)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("video", nargs="?", type=Path)
    ap.add_argument("--out", type=Path, default=None)
    ap.add_argument("--fps", type=float, default=0.5, help="固定间隔抽帧频率（每秒帧数）")
    ap.add_argument("--scene", type=float, default=0.32)
    ap.add_argument("--no-image", action="store_true", help="关闭图片相似度兜底")
    ap.add_argument("--hash-index", action="store_true", help="只重建卡图哈希索引")
    ap.add_argument("--keep-frames", action="store_true")
    ap.add_argument("--json", action="store_true", help="结果打印到 stdout")
    a = ap.parse_args()

    if a.hash_index:
        cards, pics = load_cards()
        build_hash_index(pics, cards, force=True)
        return 0

    if not a.video or not a.video.is_file():
        ap.error("需要视频路径")

    res = analyze(a.video, fps=a.fps, scene=a.scene,
                  use_image=not a.no_image, keep_frames=a.keep_frames)

    out = a.out
    if out is None:
        FTK_DIR.mkdir(parents=True, exist_ok=True)
        out = FTK_DIR / "last.json"
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(res, ensure_ascii=False, indent=1), encoding="utf-8")
    log(f"[out] {out}  卡 {len(res['cards'])} 种 / 时间轴 {len(res['timeline'])} 段")

    if a.json:
        print(json.dumps(res, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
