#!/bin/bash
# ============================================================
#  YGOCardSearch 一键启动
#  双击运行：已运行则重启，未运行则启动并自动打开网页
# ============================================================
set -u

# 切到脚本所在目录（双击时 cwd 可能是 home）
cd "$(dirname "$0")" || exit 1

PORT=8777
PY=python3

hr() { printf '=%.0s' {1..52}; echo; }

clear 2>/dev/null
hr
echo "   游戏王 卡片检索器  —  一键启动"
hr

# ---------- 1. 首次运行：生成索引 ----------
if [ ! -f data/cards.json ]; then
  echo "[i] 首次运行，正在从 cards.cdb 生成索引…"
  echo
  if ! $PY solvers/build_data.py --gzip; then
    echo
    echo "[x] 索引生成失败。请确认已安装 python3，且 YGOPro2 的 cards.cdb 存在。"
    echo
    read -n 1 -s -r -p "按任意键关闭…"
    exit 1
  fi
  echo
fi

# ---------- 1.5 禁卡表（缺失或 lflist.conf 更新后重建） ----------
if [ ! -f data/banlist.json ]; then
  echo "[i] 生成禁卡表…"
  $PY solvers/build_banlist.py || echo "[!] 禁卡表生成失败（不影响使用，只是没有禁卡标记）"
  echo
fi

# ---------- 1.6 FTK 视频拆解依赖（-Pillow / numpy / Vision OCR） ----------
if [ ! -x .venv/bin/python ]; then
  echo "[i] 首次启用视频拆解，创建 Python 环境（约 1–2 分钟）…"
  $PY -m venv .venv >/dev/null 2>&1 && \
    .venv/bin/pip install -q --upgrade pip >/dev/null 2>&1 && \
    .venv/bin/pip install -q Pillow numpy >/dev/null 2>&1 && \
    echo "    完成" || echo "[!] 环境创建失败，视频拆解暂时用不了（其他功能不受影响）"
  echo
fi

# ---------- 2. launchd 常驻服务（首选） ----------
# 若已装 com.ygo.cardsearch.plist，交给 launchd 管理（开机自启+崩溃自动重启），
# 不要 kill+前台 exec——那会和 KeepAlive 抢端口。
LAUNCHD_PLIST="$HOME/Library/LaunchAgents/com.ygo.cardsearch.plist"
if [ -f "$LAUNCHD_PLIST" ] && launchctl list 2>/dev/null | grep -q 'com.ygo.cardsearch'; then
  launchctl kickstart -k "gui/$(id -u)/com.ygo.cardsearch" 2>/dev/null
  for _ in $(seq 1 30); do
    sleep 0.2
    curl -s -m 1 -o /dev/null "http://127.0.0.1:$PORT/" && break
  done
  echo "[i] launchd 常驻服务已重启（崩溃/关机后会自动恢复）"
  echo "[→] 地址：http://127.0.0.1:$PORT"
  [ -z "${YGO_NO_OPEN:-}" ] && open "http://127.0.0.1:$PORT" 2>/dev/null
  exit 0
fi

# ---------- 3. 检查端口占用（无 launchd 时的传统路径） ----------
OLD_PID=$(lsof -ti tcp:"$PORT" -sTCP:LISTEN 2>/dev/null | head -1)

restart=0
if [ -n "$OLD_PID" ]; then
  CMD=$(ps -p "$OLD_PID" -o command= 2>/dev/null)
  if printf '%s' "$CMD" | grep -q "serve.py"; then
    restart=1
    echo "[i] 检测到服务已在运行 (PID $OLD_PID)"
    echo "    正在重启…"
  else
    echo "[!] 端口 $PORT 被其他程序占用："
    echo "    $CMD"
    echo
    echo "    请先关闭它，或修改本脚本里的 PORT 后重试。"
    echo
    read -n 1 -s -r -p "按任意键关闭…"
    exit 1
  fi
else
  echo "[i] 未检测到运行中的服务，正在启动…"
fi

# ---------- 4. 停掉旧进程 ----------
if [ "$restart" = "1" ]; then
  kill "$OLD_PID" 2>/dev/null
  for _ in $(seq 1 30); do
    sleep 0.1
    lsof -ti tcp:"$PORT" -sTCP:LISTEN >/dev/null 2>&1 || break
  done
  # 还占着就强杀
  if lsof -ti tcp:"$PORT" -sTCP:LISTEN >/dev/null 2>&1; then
    kill -9 "$OLD_PID" 2>/dev/null
    sleep 0.3
  fi
  echo "    旧进程已停止"
fi

# ---------- 5. 启动 ----------
echo
echo "[→] 地址：http://127.0.0.1:$PORT"
echo "    关闭本窗口，或按 Ctrl+C 停止服务"
echo
hr
echo

# 设置 YGO_NO_OPEN=1 可禁止自动打开浏览器（调试用）
OPEN_FLAG="--open"
[ -n "${YGO_NO_OPEN:-}" ] && OPEN_FLAG=""

exec "$PY" serve.py --port "$PORT" $OPEN_FLAG
