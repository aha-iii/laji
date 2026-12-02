#!/usr/bin/env bash
if [ -z "${BASH_VERSION:-}" ]; then
  exec /usr/bin/env bash "$0" "$@"
fi

set -euo pipefail

export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"
if [ -s "$NVM_DIR/nvm.sh" ]; then
  # shellcheck source=/dev/null
  . "$NVM_DIR/nvm.sh"
  nvm use 22 >/dev/null 2>&1 || nvm use 20 >/dev/null 2>&1 || true
fi

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PROXY_DIR="$ROOT/services/cursor-inference-proxy"

export HOST="${CURSOR_INFERENCE_HOST:-127.0.0.1}"
export PORT="${CURSOR_INFERENCE_PORT:-8787}"
export DEFAULT_MODEL="${CURSOR_INFERENCE_MODEL:-composer-2.5}"
export CURSOR_EMIT_TOOL_CALLS="${CURSOR_EMIT_TOOL_CALLS:-false}"

if [ -z "${CURSOR_API_KEY:-}" ]; then
  echo "CURSOR_API_KEY is required (Cursor Dashboard -> Integrations)" >&2
  exit 1
fi

if [ ! -d "$PROXY_DIR/node_modules" ]; then
  bash "$ROOT/scripts/setup-cursor-proxy-wsl.sh"
fi

cd "$PROXY_DIR"
exec npm run start
