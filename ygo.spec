# -*- mode: python ; coding: utf-8 -*-
"""PyInstaller onefile 打包配置：YGOCardSearch Windows 单 exe。
在 Windows 上用 Python 3.12 执行：
  python -m PyInstaller --noconfirm --clean ygo.spec
"""
from pathlib import Path

# spec 所在目录即项目根（构建时源码已被复制到 C:\ygobuild）
ROOT = Path(SPEC).resolve().parent if 'SPEC' in dir() else Path('.').resolve()

# 需要打进 exe 的资源（相对 ROOT）
datas = []
def add_file(rel):
    p = ROOT / rel
    if p.is_file():
        datas.append((str(p), '.'))

def add_dir(rel):
    p = ROOT / rel
    if p.is_dir():
        datas.append((str(p), rel))

for _f in [
    'index.html', 'version.json', 'serve.py', 'updater.py', 'build_data.py',
    'build_banlist.py', 'build_ftk.py', 'build_replay.py', 'ftk_probe.py',
    'ftk_solver.py', 'deck_sim.py', 'dfs_solver.py', 'dfs_solver.sh',
    'beam_solver.py', 'beam_solver.sh', 'xyz_summon_modes.py', 'ocgcli.py',
    'ai_config.example.json',
]:
    add_file(_f)
add_dir('web')

# 不含 data/（卡数据、卡图、AI 会话、个人画布均不分发）

a = Analysis(
    ['launcher.py'],
    pathex=[str(ROOT)],
    binaries=[],
    datas=datas,
    hiddenimports=[
        'webview', 'webview.platforms', 'webview.platforms.edgechromium',
        'webview.platforms.winforms', 'updater', 'serve', 'build_data',
    ],
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=['numpy', 'pandas', 'PIL', 'matplotlib'],
    noarchive=False,
)
pyz = PYZ(a.pure)

exe = EXE(
    pyz,
    a.scripts,
    a.binaries,
    a.datas,
    [],
    name='YGOCardSearch-1.0.0-win-x64.exe',
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=True,
    upx_exclude=[],
    runtime_tmpdir=None,
    console=False,          # 无控制台窗口（纯 GUI）
    disable_windowed_traceback=False,
    argv_emulation=False,
    target_arch=None,
    codesign_identity=None,
    entitlements_file=None,
)
