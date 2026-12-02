#!/usr/bin/env bash
if [ -z "${BASH_VERSION:-}" ]; then
  exec /usr/bin/env bash "$0" "$@"
fi

set -euo pipefail

# One-shot Laji workbench launcher (WSL/Linux).
#
# Usage:
#   bash scripts/start-laji.sh
#   bash scripts/start-laji.sh --setup --build
#   bash scripts/start-laji.sh --quick
#   bash scripts/start-laji.sh --folder /mnt/d/workspace/waf

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=vscode/lib/common.sh
source "$SCRIPT_DIR/vscode/lib/common.sh"

REPO_ROOT="$(nerve_root)"
VSCODE_DIR="$(vscode_root)"
EXT_JS="$REPO_ROOT/apps/vscode-extension/dist/extension.js"
MAIN_JS="$VSCODE_DIR/out/main.js"
MONOREPO_ROOT="$(cd "$REPO_ROOT/.." && pwd)"

SETUP=0
BUILD=0
QUICK=0
FOLDER=""

while [ $# -gt 0 ]; do
  case "$1" in
    --setup) SETUP=1 ;;
    --build) BUILD=1 ;;
    --quick) QUICK=1 ;;
    --folder)
      shift
      FOLDER="${1:-}"
      ;;
    -h|--help)
      echo "usage: bash scripts/start-laji.sh [--setup] [--build] [--quick] [--folder PATH]"
      exit 0
      ;;
    *)
      echo "unknown arg: $1" >&2
      exit 2
      ;;
  esac
  shift
done

if [ -z "$FOLDER" ]; then
  if [ -d "$MONOREPO_ROOT" ]; then FOLDER="$MONOREPO_ROOT"
  else FOLDER="$REPO_ROOT"; fi
fi

step() { echo ""; echo "==> $*"; }

if [ "$SETUP" -eq 1 ] || [ ! -d "$VSCODE_DIR" ]; then
  step "vscode setup"
  bash "$SCRIPT_DIR/vscode/setup-fork.sh"
fi

if [ "$BUILD" -eq 1 ] || [ ! -f "$MAIN_JS" ]; then
  step "vscode compile"
  bash "$SCRIPT_DIR/vscode/build.sh"
fi

if [ "$QUICK" -eq 0 ]; then
  step "building Laji extension"
  (cd "$REPO_ROOT" && npm run build -w apps/vscode-extension)
elif [ ! -f "$EXT_JS" ]; then
  echo "missing $EXT_JS; run without --quick once" >&2
  exit 1
fi

step "starting Laji (folder: $FOLDER)"
exec bash "$SCRIPT_DIR/vscode/dev.sh" "$FOLDER"
