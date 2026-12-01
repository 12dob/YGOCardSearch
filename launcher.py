"""YGOCardSearch 单文件 exe 启动器。
职责：
  1. 把内置资源从 _MEIPASS 复制到持久目录 ~/YGOCardSearch（仅首次/版本变化）
  2. 命令行分流：--rebuild（重建索引）/ --serve（仅启动服务，供窗口调用）
  3. 默认：后台启动本地服务 → pywebview 最大化窗口加载界面（与网页完全一致）
"""
from __future__ import annotations

import os
import runpy
import shutil
import subprocess
import sys
import threading
import time
import urllib.request
from pathlib import Path

PORT = 8777


def resource_dir() -> Path:
    """PyInstaller onefile 解压目录，或源码运行时的脚本目录。"""
    return Path(getattr(sys, "_MEIPASS", Path(__file__).resolve().parent))


def home_dir() -> Path:
    d = Path.home() / "YGOCardSearch"
    d.mkdir(parents=True, exist_ok=True)
    return d


# 需要复制到持久目录的资源（相对 RES）。数据目录 data/ 不复制（用户生成）。
_COPY_FILES = [
    "index.html", "version.json", "serve.py", "updater.py",
]
_COPY_DIRS = ["web", "solvers"]


def prepare_home() -> Path:
    """把只读资源复制到可写 HOME；版本变化或缺失时覆盖，用户数据保留。"""
    res, home = resource_dir(), home_dir()
    ver_src = res / "version.json"
    ver_dst = home / "version.json"
    need = True
    if ver_dst.is_file() and ver_src.is_file():
        try:
            need = ver_src.read_text(encoding="utf-8") != ver_dst.read_text(encoding="utf-8")
        except Exception:
            need = True
    if need:
        for name in _COPY_FILES:
            src = res / name
            if src.is_file():
                try:
                    shutil.copy2(src, home / name)
                except Exception:
                    pass
        for d in _COPY_DIRS:
            src = res / d
            if src.is_dir():
                dst = home / d
                if dst.exists():
                    shutil.rmtree(dst, ignore_errors=True)
                shutil.copytree(src, dst, dirs_exist_ok=True)
        try:
            if ver_src.is_file():
                shutil.copy2(ver_src, ver_dst)
        except Exception:
            pass
    (home / "data").mkdir(exist_ok=True)
    return home


def _wait_port(port: int, timeout: float = 30) -> bool:
    url = f"http://127.0.0.1:{port}/api/version"
    end = time.time() + timeout
    while time.time() < end:
        try:
            with urllib.request.urlopen(url, timeout=1) as r:
                if r.status == 200:
                    return True
        except Exception:
            pass
        time.sleep(0.25)
    return False


def run_rebuild():
    """在 HOME 上下文里重建索引。用 runpy 让 __file__ 指向 HOME，paths.json/输出目录自动正确。"""
    try:
        if getattr(sys.stdout, "reconfigure", None):  # Windows 子进程默认 gbk，强制 utf-8 防 ✓/emoji 崩
            sys.stdout.reconfigure(encoding="utf-8", errors="replace")
            sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass
    home = prepare_home()
    os.environ["YGO_HOME"] = str(home)
    script = home / "build_data.py"
    sys.argv = [str(script)]
    try:
        runpy.run_path(str(script), run_name="__main__")
    except SystemExit as e:
        return int(e.code or 0)
    except Exception as e:
        print("[!] 重建失败:", e)
        return 1
    return 0


def run_serve():
    """仅启动本地服务（供 exe 内部子进程调用）。"""
    home = prepare_home()
    os.environ["YGO_HOME"] = str(home)
    sys.argv = ["serve.py", "--port", str(PORT), "--host", "127.0.0.1"]
    import serve
    return serve.main()


def run_window():
    home = prepare_home()
    os.environ["YGO_HOME"] = str(home)

    # 后台启动服务子进程（sys.executable 在 exe 下就是本 exe，走 --serve 分流）
    if getattr(sys, "frozen", False):
        proc = subprocess.Popen([sys.executable, "--serve"],
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    else:
        proc = subprocess.Popen([sys.executable, __file__, "--serve"],
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

    if not _wait_port(PORT):
        print(f"[!] 服务启动失败（端口 {PORT}）。数据目录：{home}")

    try:
        import webview
        window = webview.create_window(
            "YGOCardSearch · 游戏王卡片检索",
            f"http://127.0.0.1:{PORT}/",
            width=1440, height=900,
            min_size=(900, 600),
            maximized=True,          # 默认最大化显示
            resizable=True,
            background_color="#15110a",
        )
        webview.start()
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except Exception:
            proc.kill()


def main():
    args = sys.argv[1:]
    if args and args[0] == "--rebuild":
        return run_rebuild()
    if args and args[0] == "--serve":
        return run_serve()
    return run_window() or 0


if __name__ == "__main__":
    sys.exit(main())
