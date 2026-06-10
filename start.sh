#!/usr/bin/env bash
# 启动 Anti-Boring-Loading 服务（局域网可访问）
set -euo pipefail

cd "$(dirname "$0")"

PORT=8000
PY=".venv/bin/python"

# 1. 端口占用检查：已在跑就不重复启动
if lsof -t -i:"$PORT" >/dev/null 2>&1; then
  echo "⚠️  端口 $PORT 已被占用，服务可能已在运行。"
  echo "    如需重启，请先执行：./stop.sh"
  echo "    访问地址：http://172.16.1.225:$PORT"
  exit 1
fi

# 2. venv 检查
if [ ! -x "$PY" ]; then
  echo "❌ 找不到虚拟环境 $PY"
  echo "   请先创建：python3 -m venv .venv && .venv/bin/pip install -r requirements.txt"
  exit 1
fi

# 3. 后台启动（脱离终端，关窗口也不停）
nohup "$PY" -m uvicorn backend.main:app --host 0.0.0.0 --port "$PORT" \
  > server.log 2>&1 &

# 4. 等一下并验证
sleep 2
if curl -s -o /dev/null -w "%{http_code}" "http://127.0.0.1:$PORT/" 2>/dev/null | grep -q 200; then
  echo "✅ 服务已启动"
  echo "   本机访问：  http://localhost:$PORT"
  echo "   局域网访问：http://172.16.1.225:$PORT"
  echo "   日志文件：  $(pwd)/server.log"
  echo "   停止服务：  ./stop.sh"
else
  echo "⚠️  启动后未能确认服务就绪，请查看日志：$(pwd)/server.log"
fi
