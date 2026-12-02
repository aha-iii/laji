#!/usr/bin/env bash
# WSL/Linux 内重装 Console 依赖（修复 Windows npm 留下的 rollup-win32-* 导致 vite 无法启动）。
if [ -z "${BASH_VERSION:-}" ]; then
  exec /usr/bin/env bash "$0" "$@"
fi
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APP="$ROOT/apps/console"

# 避免 WSL 误用 /mnt/d 上的 Windows node/npm（会装 win32 原生包）。
if [ -s "${HOME}/.nvm/nvm.sh" ]; then
  # shellcheck disable=SC1090
  . "${HOME}/.nvm/nvm.sh"
fi
if command -v node >/dev/null 2>&1 && [[ "$(command -v node)" == /mnt/* ]]; then
  echo "[console-npm] ERROR: node resolves to Windows path: $(command -v node)" >&2
  echo "[console-npm] Install Linux Node (nvm/fnm/apt) and retry inside WSL." >&2
  exit 1
fi
if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1; then
  echo "[console-npm] ERROR: Linux node/npm not found in PATH" >&2
  exit 1
fi
echo "[console-npm] using node $(node -v) at $(command -v node)"

if [ ! -d /proc/version ] || ! grep -qi microsoft /proc/version 2>/dev/null; then
  echo "[console-npm] warn: not WSL; still installing for $(uname -s)/$(uname -m)" >&2
fi

cd "$APP"
echo "[console-npm] clean node_modules + lockfile in $APP"
rm -rf node_modules package-lock.json

echo "[console-npm] npm install (linux optional deps)…"
npm install --include=optional

ROLLUP_VER="$(node -p "require('rollup/package.json').version")"
echo "[console-npm] ensure @rollup/rollup-linux-x64-gnu@${ROLLUP_VER}"
npm install "@rollup/rollup-linux-x64-gnu@${ROLLUP_VER}" --no-save --include=optional

if [ ! -d node_modules/@rollup/rollup-linux-x64-gnu ]; then
  echo "[console-npm] ERROR: @rollup/rollup-linux-x64-gnu still missing" >&2
  ls -la node_modules/@rollup/ || true
  exit 1
fi

echo "[console-npm] OK — run: cd apps/console && npm run dev"
echo "[console-npm] Do NOT run npm install from Windows PowerShell on this repo path."
