#!/usr/bin/env bash
if [ -z "${BASH_VERSION:-}" ]; then
  exec /usr/bin/env bash "$0" "$@"
fi

set -euo pipefail

here="$(cd "$(dirname "$0")/.." && pwd)"
cd "$here"

# System-wide Node (/usr/local/lib/nodejs/...) often sets this; nvm refuses to load.
unset npm_config_prefix
unset PREFIX 2>/dev/null || true

nvm_loaded=0
for candidate in "${NVM_DIR:+$NVM_DIR/nvm.sh}" "$HOME/.nvm/nvm.sh" /home/lucongming/.nvm/nvm.sh; do
  if [ -n "$candidate" ] && [ -f "$candidate" ]; then
    # shellcheck disable=SC1090
    export NVM_DIR="$(dirname "$candidate")"
    source "$candidate"
    nvm_loaded=1
    break
  fi
done

if [ "$nvm_loaded" -eq 0 ]; then
  echo "[dev:wsl] nvm not found. Install nvm or run as user lucongming (su - lucongming)." >&2
  exit 1
fi

if [ -f "$here/../../.nvmrc" ]; then
  nvm install >/dev/null 2>&1 || true
  nvm use >/dev/null 2>&1 || true
fi
nvm use 22 >/dev/null 2>&1 || nvm use 20 >/dev/null 2>&1 || true

if ! command -v node >/dev/null 2>&1; then
  echo "[dev:wsl] node not on PATH after nvm use." >&2
  exit 1
fi

# /mnt/d bind mounts: chokidar polling for optional HMR; default static renderer (no Vite dev server).
if [[ "$here" == /mnt/* ]]; then
  export VITE_USE_POLLING=1
  export CHOKIDAR_USEPOLLING=1
  export CHOKIDAR_INTERVAL=1000
  ulimit -n 65536 2>/dev/null || ulimit -n 8192 2>/dev/null || ulimit -n 4096 2>/dev/null || true
fi

export NERVE_DEV_BOOTSTRAPPED=1

# Static path avoids Vite + Electron dual inotify on /mnt (EMFILE → blank window). UI edits: npm run build:renderer then restart.
if [[ "$here" == /mnt/* ]] && [[ "${NERVE_DEV_WSL_HMR:-}" != "1" ]]; then
  echo "[dev:wsl] /mnt bind mount: static renderer (no Vite dev server). HMR: NERVE_DEV_WSL_HMR=1 npm run dev:wsl"
  node esbuild.mjs
  npx vite build
  exec node scripts/run-electron.mjs
fi

exec node scripts/dev.mjs
