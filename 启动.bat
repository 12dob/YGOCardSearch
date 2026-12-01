@echo off
chcp 65001 >nul
setlocal EnableDelayedExpansion
cd /d "%~dp0"

title 游戏王 卡片检索器 - 启动器

echo ====================================================
echo    游戏王 卡片检索器 YGOCardSearch - 一键启动
echo ====================================================
echo.

REM ---------- 1. 找 Python ----------
set "PY="
where py >nul 2>&1
if %errorlevel%==0 (
    py -3 --version >nul 2>&1
    if !errorlevel!==0 set "PY=py -3"
)
if not defined PY (
    where python >nul 2>&1
    if !errorlevel!==0 (
        echo [x] 没找到 Python 3。请先安装：https://www.python.org/downloads/
        echo     安装时务必勾选 "Add Python to PATH"。
        pause
        exit /b 1
    )
    set "PY=python"
)
%PY% --version

REM ---------- 2. 首次运行：生成索引 ----------
if not exist "data\cards.json" (
    echo.
    echo [i] 首次运行，正在从 cards.cdb 生成索引...
    echo     如果提示找不到 cards.cdb，没关系——启动后网页会弹出配置引导，
    echo     填入你的 MyCard/YGOPro2 卡库路径后点"重新生成索引"即可。
    echo.
    %PY% solvers/build_data.py --gzip
    if errorlevel 1 echo [!] 索引未生成，先继续启动；网页里配置好路径再重建。
)
if not exist "data\banlist.json" (
    echo [i] 生成禁卡表...
    %PY% solvers/build_banlist.py >nul 2>&1 || echo [!] 禁卡表跳过（不影响检索）
)

REM ---------- 3. 端口占用检查 ----------
set "PORT=8777"
netstat -ano | findstr /r /c:":%PORT% .*LISTENING" >nul 2>&1
if %errorlevel%==0 (
    echo.
    echo [i] 端口 %PORT% 已有程序在监听。
    echo     如果就是本工具的服务，直接打开网页即可；
    echo     若是别的程序，请关闭它或改本脚本里的 PORT 后重试。
)

REM ---------- 4. 启动服务 ----------
echo.
echo [→] 服务启动后浏览器会自动打开：http://127.0.0.1:%PORT%
echo     关闭本窗口即停止服务。
echo ====================================================
echo.
%PY% serve.py --port %PORT% --open
pause
