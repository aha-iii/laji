#!/usr/bin/env bash
if [ -z "${BASH_VERSION:-}" ]; then
  exec /usr/bin/env bash "$0" "$@"
fi

set -euo pipefail

# Monorepo root (Nerve-agent/)
nerve_root() {
  cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd
}

vscode_root() {
  echo "$(nerve_root)/vendor/vscode"
}

cortex_vscode_root() {
  echo "$(nerve_root)/apps/laji-vscode"
}

extension_src() {
  echo "$(nerve_root)/apps/vscode-extension"
}

require_cmd() {
  if ! command -v "$1" >/dev/null 2>&1; then
    echo "missing required command: $1" >&2
    exit 1
  fi
}

# VS Code build needs Node 20+ inside WSL (Windows node.exe is not enough for native modules).
bootstrap_node() {
  if [ -s "${NVM_DIR:-$HOME/.nvm}/nvm.sh" ]; then
    # shellcheck source=/dev/null
    . "${NVM_DIR:-$HOME/.nvm}/nvm.sh"
    nvm use 20 >/dev/null 2>&1 || nvm use 22 >/dev/null 2>&1 || true
  fi
  if ! command -v node >/dev/null 2>&1; then
    echo "node not found in WSL; install Node 20+ (e.g. nvm install 20) before vscode:build" >&2
    exit 1
  fi
}

# Code OSS 1.96+ uses npm (package-lock.json); yarn triggers preinstall.js failure.
bootstrap_vscode_npm() {
  bootstrap_node
  require_cmd npm
  local nvmrc
  nvmrc="$(cat "$(vscode_root)/.nvmrc" 2>/dev/null | tr -d ' \r\n' || true)"
  if [ -n "$nvmrc" ]; then
    echo "==> vendor/vscode expects Node $nvmrc (current: $(node -v))"
  fi
}
