#!/usr/bin/env bash
if [ -z "${BASH_VERSION:-}" ]; then
  exec /usr/bin/env bash "$0" "$@"
fi

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
if [ -x "$ROOT/scripts/start-cursor-proxy-wsl.sh" ] && command -v node >/dev/null 2>&1; then
  exec bash "$ROOT/scripts/start-cursor-proxy-wsl.sh" "$@"
fi

PROXY_DIR="$ROOT/services/cursor-inference-proxy"

export HOST="${CURSOR_INFERENCE_HOST:-127.0.0.1}"
export PORT="${CURSOR_INFERENCE_PORT:-8787}"
export DEFAULT_MODEL="${CURSOR_INFERENCE_MODEL:-composer-2.5}"
# client tool loop：请求带 tools 时由调用方（Laji）执行，不在 proxy 内跑 Cursor 内置工具。
export CURSOR_EMIT_TOOL_CALLS="${CURSOR_EMIT_TOOL_CALLS:-false}"

if [ -z "${CURSOR_API_KEY:-}" ]; then
  echo "CURSOR_API_KEY is required (Cursor Dashboard → Integrations)" >&2
  exit 1
fi

if [ ! -d "$PROXY_DIR/node_modules" ]; then
  bash "$ROOT/scripts/setup-cursor-proxy.sh"
fi

cd "$PROXY_DIR"
exec npm run start
