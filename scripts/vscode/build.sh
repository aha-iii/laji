#!/usr/bin/env bash
if [ -z "${BASH_VERSION:-}" ]; then
  exec /usr/bin/env bash "$0" "$@"
fi

set -euo pipefail

# Compile Code OSS workbench (upstream: npm run compile).

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/common.sh
source "$SCRIPT_DIR/lib/common.sh"

VSCODE_DIR="$(vscode_root)"

if [ ! -d "$VSCODE_DIR" ]; then
  echo "vendor/vscode missing; run: bash scripts/vscode/setup-fork.sh" >&2
  exit 1
fi

bootstrap_vscode_npm

if [ ! -f "$VSCODE_DIR/node_modules/gulp/bin/gulp.js" ]; then
  echo "missing gulp; run: bash scripts/vscode/setup-fork.sh (or: cd vendor/vscode && rm -rf node_modules && npm ci)" >&2
  exit 1
fi

# Code OSS compile is memory-heavy; override with NODE_OPTIONS if needed.
if [ -z "${NODE_OPTIONS:-}" ] || [[ "${NODE_OPTIONS:-}" != *max-old-space-size* ]]; then
  export NODE_OPTIONS="${NODE_OPTIONS:-} --max-old-space-size=${VSCODE_NODE_HEAP_MB:-8192}"
fi

echo "==> compiling Code OSS in $VSCODE_DIR"
echo "    NODE_OPTIONS=${NODE_OPTIONS}"
set +e
(cd "$VSCODE_DIR" && npm run compile 2>&1 | tail -n 80)
exit_code=$?
set -e
echo "==> compile finished (exit $exit_code)"
if [ "$exit_code" -ne 0 ]; then
  exit "$exit_code"
fi

APP_NAME="$(node -p "require('$VSCODE_DIR/product.json').applicationName")"
ELECTRON_BIN="$VSCODE_DIR/.build/electron/$APP_NAME"
if [ ! -x "$ELECTRON_BIN" ] && [ ! -f "$ELECTRON_BIN" ]; then
  echo "==> downloading Electron for $(uname -s)/$(uname -m)"
  (cd "$VSCODE_DIR" && npm run electron)
fi

exit 0
