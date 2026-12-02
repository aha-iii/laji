#!/usr/bin/env bash
if [ -z "${BASH_VERSION:-}" ]; then
  exec /usr/bin/env bash "$0" "$@"
fi

set -euo pipefail

# Ensure built-in laji extension symlink + product overrides.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/common.sh
source "$SCRIPT_DIR/lib/common.sh"

ROOT="$(nerve_root)"
VSCODE_DIR="$(vscode_root)"
CORTEX_DIR="$(cortex_vscode_root)"
EXT_SRC="$(extension_src)"
LINK_TARGET="$VSCODE_DIR/extensions/laji"
OVERRIDES="$CORTEX_DIR/product.overrides.json"
PRODUCT="$VSCODE_DIR/product.json"

if [ ! -d "$VSCODE_DIR" ]; then
  echo "vendor/vscode missing; run: bash scripts/vscode/setup-fork.sh" >&2
  exit 1
fi

needs_merge=0
if [ ! -f "$PRODUCT" ]; then
  needs_merge=1
elif python3 - "$PRODUCT" "$OVERRIDES" <<'PY'
import json
import sys

product_path, overrides_path = sys.argv[1], sys.argv[2]
with open(product_path, encoding="utf-8") as f:
    product = json.load(f)
with open(overrides_path, encoding="utf-8") as f:
    overrides = json.load(f)
for key, want in overrides.items():
    if product.get(key) != want:
        sys.exit(0)
sys.exit(1)
PY
then
  needs_merge=1
fi

if [ "$needs_merge" -eq 1 ]; then
  echo "==> merging product.overrides.json (Laji branding)"
  python3 - "$PRODUCT" "$OVERRIDES" <<'PY'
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
  python3 "$CORTEX_DIR/apply-branding.py" "$VSCODE_DIR"
  python3 "$CORTEX_DIR/patch-vscode-fork.py" "$VSCODE_DIR"
  if command -v node >/dev/null 2>&1 && [ -f "$CORTEX_DIR/apply-icons.mjs" ]; then
    echo "==> applying Laji icons to Code OSS resources"
    node "$CORTEX_DIR/apply-icons.mjs" "$VSCODE_DIR"
  fi
fi

if [ -L "$LINK_TARGET" ] && [ "$(readlink -f "$LINK_TARGET")" = "$(readlink -f "$EXT_SRC")" ]; then
  :
else
  if [ -L "$LINK_TARGET" ] || [ -e "$LINK_TARGET" ]; then
    rm -rf "$LINK_TARGET"
  fi
  echo "==> linking built-in extension: $EXT_SRC -> $LINK_TARGET"
  ln -s "$EXT_SRC" "$LINK_TARGET"
fi

if [ ! -f "$EXT_SRC/dist/extension.js" ]; then
  echo "WARNING: $EXT_SRC/dist/extension.js missing; run: npm run build -w apps/vscode-extension" >&2
fi

echo "built-in extension ready: $LINK_TARGET"
