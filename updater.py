"""版本检查 / 更新下载（供 serve.py API 与 exe 启动器共用，仅标准库）。"""
from __future__ import annotations

import json
import os
import re
import threading
import time
import uuid
from pathlib import Path
from urllib import request as urlrequest

HERE = Path(__file__).resolve().parent
VERSION_FILE = HERE / "version.json"

REPO = "12dob/YGOCardSearch"
# GitHub Release 直链（用于查版本）；下载走国内 ghproxy 镜像加速
API_LATEST = f"https://api.github.com/repos/{REPO}/releases/latest"
RELEASE_DL = f"https://github.com/{REPO}/releases/latest/download/"

# 国内加速前缀，按顺序尝试；留空列表 = 直连
MIRRORS = [
    "https://ghproxy.net/",     # 实测最快，优先
    "https://ghfast.top/",
    "",  # 直连兜底
]
UA = {"User-Agent": "YGOCardSearch-Updater/1.0"}


def local_version() -> str:
    try:
        return json.loads(VERSION_FILE.read_text(encoding="utf-8"))["version"]
    except Exception:
        return "0.0.0"


def asset_name(version: str | None = None) -> str:
    v = version or local_version()
    return f"YGOCardSearch-{v}-win-x64.exe"


def _ver_tuple(v: str):
    nums = re.findall(r"\d+", v or "")
    return tuple(int(n) for n in nums[:3]) or (0, 0, 0)


def is_new_major(remote: str, local: str | None = None) -> bool:
    """仅当远端 major（第一位）更大时算「大版本更新」。"""
    r, l = _ver_tuple(remote), _ver_tuple(local or local_version())
    return r[0] > l[0]


def check_update(timeout: int = 8) -> dict:
    """查 GitHub 最新 Release；返回版本/tag/是否大版本更新/下载文件名。"""
    local = local_version()
    try:
        req = urlrequest.Request(API_LATEST, headers=UA)
        with urlrequest.urlopen(req, timeout=timeout) as resp:
            data = json.loads(resp.read().decode("utf-8"))
        tag = data.get("tag_name") or ""
        remote = tag.lstrip("vV") or (data.get("name") or "").strip()
        assets = [a.get("name", "") for a in (data.get("assets") or [])]
        # 找 win x64 exe；没有则用 version.json 的命名规则
        exe = next((a for a in assets if a.lower().endswith(".exe") and "win" in a.lower()), None)
        exe = exe or next((a for a in assets if a.lower().endswith(".exe")), None)
        exe = exe or asset_name(remote)
        return {
            "ok": True,
            "local": local,
            "remote": remote,
            "tag": tag,
            "major": is_new_major(remote, local),
            "asset": exe,
            "notes": (data.get("body") or "")[:1500],
            "url": data.get("html_url") or f"https://github.com/{REPO}/releases",
        }
    except Exception as e:
        return {"ok": False, "local": local, "error": str(e)}


def downloads_dir() -> Path:
    """跨平台「下载」文件夹：优先系统 Downloads，不存在则回退 home。"""
    d = Path.home() / "Downloads"
    if d.is_dir():
        return d
    # Windows 中文系统可能是「下载」
    for name in ("下载", "Downloads"):
        p = Path.home() / name
        if p.is_dir():
            return p
    return Path.home()


def download_update(version: str | None = None, asset: str | None = None,
                    timeout: int = 15, progress=None) -> dict:
    """走国内镜像下载 exe 到「下载」文件夹，返回保存路径。
    每个镜像读超时 15s + 总时长 120s 保护，慢镜像自动切下一个。"""
    ver = version or local_version()
    name = asset or asset_name(ver)
    url_path = f"{RELEASE_DL}{name}"
    target = downloads_dir() / name
    last_err = None
    for prefix in MIRRORS:
        url = prefix + url_path if prefix else url_path
        started = time.time()
        try:
            req = urlrequest.Request(url, headers=UA)
            with urlrequest.urlopen(req, timeout=timeout) as resp, open(target, "wb") as f:
                total = int(resp.headers.get("Content-Length", "0") or 0)
                got = 0
                while True:
                    chunk = resp.read(262144)
                    if not chunk:
                        break
                    f.write(chunk)
                    got += len(chunk)
                    if progress:
                        progress(got, total)
                    # 单镜像总耗时上限：超过 120s 还没下完就换镜像
                    if time.time() - started > 120:
                        raise TimeoutError("镜像过慢，切换下一个")
            if target.stat().st_size > 100000:  # 至少 100KB，防下载到错误页
                return {"ok": True, "path": str(target), "size": target.stat().st_size,
                        "version": ver, "via": prefix or "direct"}
            last_err = "下载文件过小，疑似错误页"
        except Exception as e:
            last_err = str(e)
            try:
                if target.exists():
                    target.unlink()
            except Exception:
                pass
            continue
    return {"ok": False, "error": last_err or "所有镜像均失败"}


# ---- 异步下载任务（避免阻塞 HTTP 请求线程，前端轮询进度）----
_UTASKS = {}
_UTASKS_LOCK = threading.Lock()


def start_download(version=None, asset=None) -> str:
    tid = uuid.uuid4().hex[:12]
    with _UTASKS_LOCK:
        _UTASKS[tid] = {"status": "downloading", "got": 0, "total": 0, "result": None}
    def run():
        def prog(got, total):
            with _UTASKS_LOCK:
                _UTASKS[tid]["got"] = got
                _UTASKS[tid]["total"] = total
        res = download_update(version, asset, progress=prog)
        with _UTASKS_LOCK:
            t = _UTASKS[tid]
            t["status"] = "done" if res.get("ok") else "error"
            t["result"] = res
    threading.Thread(target=run, daemon=True).start()
    return tid


def task_status(tid: str) -> dict:
    with _UTASKS_LOCK:
        t = _UTASKS.get(tid)
        if not t:
            return {"ok": False, "error": "未知任务"}
        out = dict(t)
    out["ok"] = True
    return out
