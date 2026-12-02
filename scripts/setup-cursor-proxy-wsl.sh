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

if ! command -v node >/dev/null 2>&1; then
  echo "node not found in WSL; install via nvm (nvm install 22)" >&2
  exit 1
fi
if ! command -v git >/dev/null 2>&1; then
  echo "git not found in WSL" >&2
  exit 1
fi

echo "[setup-cursor-proxy] node=$(command -v node) ($(node -v))"
echo "[setup-cursor-proxy] npm install in $PROXY_DIR"
cd "$PROXY_DIR"
npm install
touch node_modules/.nerve-cursor-proxy-ready
echo "[setup-cursor-proxy] ready"
