#!/usr/bin/env bash
# 在 WSL/Linux 内启动 Console 开发服务器（:5188）。
if [ -z "${BASH_VERSION:-}" ]; then
  exec /usr/bin/env bash "$0" "$@"
fi
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APP="$ROOT/apps/console"

if [ -s "${HOME}/.nvm/nvm.sh" ]; then
  # shellcheck disable=SC1090
  . "${HOME}/.nvm/nvm.sh"
fi
if command -v node >/dev/null 2>&1 && [[ "$(command -v node)" == /mnt/* ]]; then
  echo "[console-dev] ERROR: node resolves to Windows path: $(command -v node)" >&2
  echo "[console-dev] Run: bash scripts/console-npm-install.sh  (inside WSL with Linux Node)" >&2
  exit 1
fi

if [ ! -x "$APP/node_modules/.bin/vite" ]; then
  echo "[console-dev] vite missing — running console-npm-install.sh…"
  bash "$ROOT/scripts/console-npm-install.sh"
fi

if [ ! -d "$APP/node_modules/@rollup/rollup-linux-x64-gnu" ]; then
  echo "[console-dev] ERROR: Linux rollup binding missing. Run: bash scripts/console-npm-install.sh" >&2
  exit 1
fi

PORT="${NERVE_CONSOLE_PORT:-5188}"
if command -v ss >/dev/null 2>&1 && ss -tln | grep -q ":${PORT} "; then
  echo "[console-dev] ERROR: port ${PORT} already in use (stale vite?)." >&2
  echo "[console-dev] Free it: fuser -k ${PORT}/tcp   # or: kill \$(ss -tlnp | sed -n 's/.*:${PORT} .*pid=\\([0-9]*\\).*/\\1/p' | head -1)" >&2
  exit 1
fi

cd "$APP"
echo "[console-dev] http://127.0.0.1:5188/ (proxy /api -> control-api)"
exec npm run dev
