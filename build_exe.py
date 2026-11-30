"""在 Windows 上运行：把干净源码复制到 C:\\ygobuild 并打单 exe。
用法：
  C:\\Users\\APP  King\\AppData\\Local\\Programs\\Python\\Python312\\python.exe build_exe.py
输出：C:\\ygobuild\\dist\\YGOCardSearch-1.0.0-win-x64.exe
"""
from __future__ import annotations
import os
import shutil
import subprocess
import sys
from pathlib import Path

SRC = Path(__file__).resolve().parent
DST = Path(r"C:\ygobuild")

# 复制时排除的项目（隐私数据 / 大文件 / 版本控制 / 运行时生成）
EXCLUDE_TOP = {
    ".git", "data", "ai_config.json", "paths.json", "deckpath.json",
    "ai_sessions", ".venv", "__pycache__", "dist", "build",
    "B站推广文案.md", "AGENTS.md", "CLAUDE.md",
}
EXCLUDE_SUFFIX = {".pyc", ".png", ".jpg", ".jpeg", ".webp", ".mp4", ".mov"}


def main():
    print(f"[1/3] 复制源码：{SRC} -> {DST}")
    if DST.exists():
        shutil.rmtree(DST, ignore_errors=True)
    DST.mkdir(parents=True, exist_ok=True)
    for item in SRC.iterdir():
        if item.name in EXCLUDE_TOP:
            continue
        if item.is_file() and item.suffix.lower() in EXCLUDE_SUFFIX:
            continue
        dst = DST / item.name
        if item.is_dir():
            # web/ 里只有 html/css/js，其余目录按需
            shutil.copytree(item, dst,
                            ignore=shutil.ignore_patterns("*.png", "*.jpg", "*.pyc", "__pycache__"))
        else:
            shutil.copy2(item, dst)

    print("[2/3] 从 version.json 读取版本号")
    import json
    ver = json.loads((DST / "version.json").read_text(encoding="utf-8"))["version"]
    spec = DST / "ygo.spec"
    spec.write_text(
        spec.read_text(encoding="utf-8").replace("YGOCardSearch-1.0.0-win-x64.exe",
                                                  f"YGOCardSearch-{ver}-win-x64.exe"),
        encoding="utf-8",
    )

    print("[3/3] PyInstaller onefile 打包...")
    cmd = [sys.executable, "-m", "PyInstaller", "--noconfirm", "--clean", "ygo.spec"]
    cp = subprocess.run(cmd, cwd=str(DST))
    if cp.returncode != 0:
        print("[!] 打包失败")
        return cp.returncode
    exe = DST / "dist" / f"YGOCardSearch-{ver}-win-x64.exe"
    print(f"\n✅ 完成：{exe}  ({exe.stat().st_size/1048576:.1f} MB)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
