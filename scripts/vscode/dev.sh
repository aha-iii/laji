#!/usr/bin/env bash
if [ -z "${BASH_VERSION:-}" ]; then
  exec /usr/bin/env bash "$0" "$@"
fi

set -euo pipefail

# Launch Laji-branded Code OSS dev workbench.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/common.sh
source "$SCRIPT_DIR/lib/common.sh"

VSCODE_DIR="$(vscode_root)"

if [ ! -d "$VSCODE_DIR" ]; then
  echo "vendor/vscode missing; run: bash scripts/vscode/setup-fork.sh" >&2
  exit 1
fi

if [ ! -f "$VSCODE_DIR/out/main.js" ]; then
  echo "out/main.js missing; run: bash scripts/vscode/build.sh" >&2
  exit 1
fi

bash "$SCRIPT_DIR/ensure-builtin-extension.sh"

bootstrap_vscode_npm

APP_NAME="$(node -p "require('$VSCODE_DIR/product.json').applicationName")"
ELECTRON_BIN="$VSCODE_DIR/.build/electron/$APP_NAME"
if [ ! -x "$ELECTRON_BIN" ] && [ ! -f "$ELECTRON_BIN" ]; then
  echo "==> Linux Electron missing at $ELECTRON_BIN"
  echo "    (Windows .build/electron/*.exe cannot run under WSL; downloading Linux build)"
  (cd "$VSCODE_DIR" && npm run electron)
fi

echo "==> starting Laji workbench (Code OSS dev)"
echo "    Agent chat: activity bar -> Nerve (atom icon), or Ctrl+Alt+N"
echo "    Requires lajid running (extension auto-starts by default)"
exec "$VSCODE_DIR/scripts/code.sh" "$@"
