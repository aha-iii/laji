#!/usr/bin/env bash
if [ -z "${BASH_VERSION:-}" ]; then
  exec /usr/bin/env bash "$0" "$@"
fi

set -euo pipefail

# Clone / update Code OSS, apply Laji product overrides, link built-in laji extension.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/common.sh
source "$SCRIPT_DIR/lib/common.sh"

ROOT="$(nerve_root)"
VSCODE_DIR="$(vscode_root)"
CORTEX_DIR="$(cortex_vscode_root)"
EXT_SRC="$(extension_src)"
PIN_FILE="$CORTEX_DIR/VSCODE_PIN"
OVERRIDES="$CORTEX_DIR/product.overrides.json"
VSCODE_REMOTE="${VSCODE_REMOTE:-https://github.com/microsoft/vscode.git}"

require_cmd git

if [ ! -f "$PIN_FILE" ]; then
  echo "missing VSCODE_PIN: $PIN_FILE" >&2
  exit 1
fi
PIN="$(tr -d ' \r\n' < "$PIN_FILE")"

if [ ! -d "$VSCODE_DIR/.git" ]; then
  echo "==> cloning Code OSS into $VSCODE_DIR"
  mkdir -p "$(dirname "$VSCODE_DIR")"
  git clone --depth 1 --branch "$PIN" "$VSCODE_REMOTE" "$VSCODE_DIR" 2>/dev/null || {
    echo "    shallow clone failed; full clone + checkout $PIN"
    git clone "$VSCODE_REMOTE" "$VSCODE_DIR"
    git -C "$VSCODE_DIR" checkout "$PIN"
  }
else
  echo "==> updating existing vscode fork at $VSCODE_DIR"
  git -C "$VSCODE_DIR" fetch --tags origin
  git -C "$VSCODE_DIR" checkout "$PIN"
fi

echo "==> merging product.overrides.json into product.json"
require_cmd python3
python3 - "$VSCODE_DIR/product.json" "$OVERRIDES" <<'PY'
import json
import sys

product_path, overrides_path = sys.argv[1], sys.argv[2]
with open(product_path, encoding="utf-8") as f:
    product = json.load(f)
with open(overrides_path, encoding="utf-8") as f:
    overrides = json.load(f)
product.update(overrides)
with open(product_path, "w", encoding="utf-8") as f:
    json.dump(product, f, indent=2)
    f.write("\n")
print(f"updated {product_path}")
PY

echo "==> applying Laji branding patches (walkthrough / welcome strings)"
python3 "$CORTEX_DIR/apply-branding.py" "$VSCODE_DIR"

echo "==> applying Laji fork patches (secondary sidebar extension point)"
python3 "$CORTEX_DIR/patch-vscode-fork.py" "$VSCODE_DIR"

if command -v node >/dev/null 2>&1 && [ -f "$CORTEX_DIR/apply-icons.mjs" ]; then
  echo "==> applying Laji icons (Agent CoreX logo)"
  node "$CORTEX_DIR/apply-icons.mjs" "$VSCODE_DIR"
fi

echo "==> building built-in laji extension"
bash "$SCRIPT_DIR/build-extension.sh" || echo "    (extension build skipped/failed; see above)"

LINK_TARGET="$VSCODE_DIR/extensions/laji"
if [ -L "$LINK_TARGET" ] || [ -e "$LINK_TARGET" ]; then
  rm -rf "$LINK_TARGET"
fi
echo "==> linking built-in extension: $EXT_SRC -> $LINK_TARGET"
ln -s "$EXT_SRC" "$LINK_TARGET"

needs_npm_ci=0
if [ ! -d "$VSCODE_DIR/node_modules" ]; then
  needs_npm_ci=1
elif [ ! -f "$VSCODE_DIR/node_modules/gulp/bin/gulp.js" ]; then
  echo "==> node_modules incomplete (missing gulp); reinstalling"
  needs_npm_ci=1
fi

if [ "$needs_npm_ci" -eq 1 ]; then
  echo "==> npm ci (may take several minutes)"
  echo "    Linux/WSL: if native modules fail, run: bash scripts/vscode/install-linux-deps.sh"
  echo "    Windows: install VS Build Tools (see upstream How-to-Contribute prerequisites)"
  bootstrap_vscode_npm
  if [ -d "$VSCODE_DIR/node_modules" ] && [ ! -f "$VSCODE_DIR/node_modules/gulp/bin/gulp.js" ]; then
    rm -rf "$VSCODE_DIR/node_modules"
  fi
  (cd "$VSCODE_DIR" && npm ci)
else
  echo "==> node_modules OK; skip install (run 'npm ci' in vendor/vscode if deps changed)"
fi

echo ""
echo "Setup complete."
echo "  vendor/vscode  = Code OSS $(PIN)"
echo "  product.json   = Laji branding applied"
echo "  extensions/laji -> apps/vscode-extension"
echo "  Next: bash scripts/vscode/build.sh"
echo "  Dev:  bash scripts/vscode/dev.sh"
