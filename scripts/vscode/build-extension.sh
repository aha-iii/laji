#!/usr/bin/env bash
if [ -z "${BASH_VERSION:-}" ]; then
  exec /usr/bin/env bash "$0" "$@"
fi

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/common.sh
source "$SCRIPT_DIR/lib/common.sh"

ROOT="$(nerve_root)"
EXT="$ROOT/apps/vscode-extension"

bootstrap_node
require_cmd npm

if [ -f "$EXT/dist/extension.js" ]; then
  echo "==> laji extension already built: $EXT/dist/extension.js"
  exit 0
fi

echo "==> building Laji VS Code extension"
if ! (cd "$ROOT" && npm run build -w apps/vscode-extension); then
  echo "WARN: extension build failed (often esbuild platform mismatch after Windows npm install)" >&2
  echo "      Re-run in WSL: cd $ROOT && npm run build -w apps/vscode-extension" >&2
  echo "      Or on Windows: npm run build -w apps/vscode-extension" >&2
  exit 1
fi
echo "    extension: $EXT/dist/extension.js"
