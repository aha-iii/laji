#!/usr/bin/env bash
if [ -z "${BASH_VERSION:-}" ]; then
  exec /usr/bin/env bash "$0" "$@"
fi

set -euo pipefail

# 安装并构建 Cursor OpenAI 兼容推理代理（供 Laji 作 openai_compatible 后端）。
# 推理走 Cursor 订阅；tool 执行仍在 lajid / Laji Loop。

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
if [ -x "$ROOT/scripts/setup-cursor-proxy-wsl.sh" ] && command -v node >/dev/null 2>&1; then
  exec bash "$ROOT/scripts/setup-cursor-proxy-wsl.sh" "$@"
fi

PROXY_DIR="$ROOT/services/cursor-inference-proxy"

cd "$PROXY_DIR"
if [ ! -d node_modules ] || [ ! -f node_modules/.nerve-cursor-proxy-ready ]; then
  echo "[setup-cursor-proxy] npm install in $PROXY_DIR"
  npm install
  touch node_modules/.nerve-cursor-proxy-ready
fi
node patch-laji-prompt.mjs

echo "[setup-cursor-proxy] ready — start with: bash scripts/start-cursor-proxy.sh"
