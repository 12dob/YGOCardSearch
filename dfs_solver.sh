#!/bin/sh
# DFS FTK solver 启动器：必须用 ygo-judge 的 .venv（含 pydantic/mcp）。
YGO=/Users/apple/.pi/agent/git/github.com/lukaznj/ygo-judge
export OCGCORE_LIB="$YGO/build/libocgcore.dylib"
exec "$YGO/.venv/bin/python" "$(dirname "$0")/dfs_solver.py" "$@"
