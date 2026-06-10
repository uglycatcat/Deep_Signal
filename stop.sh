#!/usr/bin/env bash
# 停止 Anti-Boring-Loading 服务
set -uo pipefail

PORT=8000

PIDS=$(lsof -t -i:"$PORT" 2>/dev/null || true)

if [ -z "$PIDS" ]; then
  echo "ℹ️  端口 $PORT 上没有运行的服务，无需停止。"
  exit 0
fi

echo "正在停止端口 $PORT 上的进程：$PIDS"
kill $PIDS 2>/dev/null || true

# 等待优雅退出，必要时强杀
sleep 1
REMAIN=$(lsof -t -i:"$PORT" 2>/dev/null || true)
if [ -n "$REMAIN" ]; then
  echo "进程未退出，强制结束：$REMAIN"
  kill -9 $REMAIN 2>/dev/null || true
fi

echo "✅ 服务已停止"
