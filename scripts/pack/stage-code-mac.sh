#!/usr/bin/env bash
# Stage the macOS Laji Code pack into apps/laji-agent/pack/laji-code so that
# electron-builder.combined.yml can embed it exactly like the Windows build does.
#
# The pack is arch specific (darwin-x64 / darwin-arm64): the Electron runtime, the
# bundled native addons and the two sidecars all come from the matching target.
#
# This is the Darwin port of scripts/vscode/dist-windows.ps1 steps 2-5:
#   built-in laji extension (symlink + product overrides) -> esbuild extension
#   -> gulp extensions-ci + minify-vscode + vscode-darwin-<arch>-min-ci
#   -> copy the production folder into pack/laji-code
#   -> drop the sidecars and the internal-test bundle into that folder
#
# Usage (on macOS, from anywhere):
#   bash scripts/pack/stage-code-mac.sh            # arm64 pack
#   bash scripts/pack/stage-code-mac.sh --x64      # Intel pack
#
# The gulp task names were verified against this fork with:
#   cd vendor/vscode && npx --no-install gulp --tasks-simple | grep darwin
# Windows has no equivalent of `vscode-win32-x64-inno-updater` here: Inno is Windows-only.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$REPO_ROOT"

log() { printf '\n==> %s\n' "$*"; }
die() { printf '\nFAIL: %s\n' "$*" >&2; exit 1; }

# gulp opens thousands of files while bundling extensions; the macOS default soft
# limit (256) kills it with EMFILE half way through.
raise_fd_limit() {
  local want
  want="$(sysctl -n kern.maxfilesperproc 2>/dev/null || echo 10240)"
  ulimit -n "$want" 2>/dev/null || ulimit -n 10240 2>/dev/null || true
}
raise_fd_limit

ARCH="arm64"
for arg in "$@"; do
  case "$arg" in
    --x64)    ARCH="x64" ;;
    --arm64)  ARCH="arm64" ;;
    *)        die "unknown argument: $arg" ;;
  esac
done
case "$ARCH" in
  x64)   TRIPLE="x86_64-apple-darwin" ;;
  arm64) TRIPLE="aarch64-apple-darwin" ;;
esac

VSCODE_DIR="vendor/vscode"
PACK_ROOT="vendor/VSCode-darwin-${ARCH}"
PACK_DST="apps/laji-agent/pack/laji-code"
IT_SRC="apps/laji-agent/pack/internal-test"
EXT_SRC="apps/vscode-extension"

log "0/6 platform and toolchain (arch: ${ARCH})"
: "${ELECTRON_MIRROR:=https://npmmirror.com/mirrors/electron/}"
export ELECTRON_MIRROR
[ "$(uname -s)" = "Darwin" ] || die "run this on macOS (uname -s = $(uname -s))"
command -v node    >/dev/null 2>&1 || die "node not found - install Node 22: brew install node@22"
command -v npm     >/dev/null 2>&1 || die "npm not found"
command -v python3 >/dev/null 2>&1 || die "python3 not found (needed to merge product.json)"
command -v rsync   >/dev/null 2>&1 || die "rsync not found"
[ -d "$VSCODE_DIR" ] || die "missing $VSCODE_DIR - run: npm run vscode:setup first"
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
[ "$NODE_MAJOR" -ge 22 ] || die "Node $(node -v) is too old; the Code build needs Node >= 22"

log "1/6 built-in laji extension (symlink + product overrides)"
mkdir -p "$VSCODE_DIR/extensions"
LINK="$VSCODE_DIR/extensions/laji"
if [ -L "$LINK" ]; then
  rm -f "$LINK"
elif [ -e "$LINK" ]; then
  die "$LINK exists and is not a symlink - move it away by hand, it may hold local edits"
fi
ln -s "$(cd "$EXT_SRC" && pwd)" "$LINK"
[ -f apps/laji-vscode/product.overrides.json ] || die "missing apps/laji-vscode/product.overrides.json"
[ -f "$VSCODE_DIR/product.json" ] || die "missing $VSCODE_DIR/product.json"
python3 - "$VSCODE_DIR/product.json" apps/laji-vscode/product.overrides.json <<'PY'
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
print("updated " + product_path)
PY

log "2/6 build the laji vscode extension"
npm run build -w apps/vscode-extension
[ -f "$EXT_SRC/dist/extension.js" ] || die "missing $EXT_SRC/dist/extension.js"

log "3/6 vendor/vscode dependencies"
if [ ! -f "$VSCODE_DIR/node_modules/gulp/bin/gulp.js" ]; then
  ( cd "$VSCODE_DIR" && npm ci --no-audit --no-fund )
fi

# node_modules here was installed on Windows, so its .node files are win32 DLLs. Gulp
# copies that tree into the pack, so the addons have to be rebuilt for the target arch
# before packaging, not after.
log "3b/6 native addons for darwin-${ARCH}"
node "$REPO_ROOT/scripts/pack/rebuild-code-natives.mjs" --arch "$ARCH"

log "4/6 gulp darwin min (bundle extensions + minify + package; the slow step)"
if [ ! -f "$VSCODE_DIR/out-build/main.js" ]; then
  log "no out-build yet - running the full target once (30-90 min)"
  ( cd "$VSCODE_DIR" && NODE_OPTIONS="--max-old-space-size=8192" \
      npx --no-install gulp "vscode-darwin-${ARCH}-min" )
else
  rm -rf "$VSCODE_DIR/.build/extensions"
  for task in extensions-ci minify-vscode "vscode-darwin-${ARCH}-min-ci"; do
    ( cd "$VSCODE_DIR" && NODE_OPTIONS="--max-old-space-size=8192" \
        npx --no-install gulp "$task" )
  done
fi
[ -f "$PACK_ROOT/resources/app/product.json" ] \
  || die "missing $PACK_ROOT/resources/app/product.json - check the gulp target for arch ${ARCH}"

log "5/6 stage sidecars + internal-test into $PACK_DST"
# Cross builds land in target/<triple>/release; a host build in target/release.
SIDECAR_DIR="target/${TRIPLE}/release"
[ -f "$SIDECAR_DIR/laji" ] || SIDECAR_DIR="target/release"
[ -f "$SIDECAR_DIR/laji" ]               || die "missing target/${TRIPLE}/release/laji - run: cargo build --release --target ${TRIPLE} -p laji -p laji-host"
[ -f "$SIDECAR_DIR/liblaji_host.dylib" ] || die "missing $SIDECAR_DIR/liblaji_host.dylib"
log "sidecars from $SIDECAR_DIR"
for f in config.toml local-api-keys.json default-settings.json; do
  [ -f "$IT_SRC/$f" ] || die "missing $IT_SRC/$f - stage it (or pack without --with-code)"
done
[ -d "$IT_SRC/laji" ] || die "missing $IT_SRC/laji - stage it (or pack without --with-code)"

rm -rf "$PACK_DST"
mkdir -p "$PACK_DST"
rsync -a "$PACK_ROOT"/ "$PACK_DST"/
mkdir -p "$PACK_DST/resources/bin" "$PACK_DST/resources/internal-test"
cp -f "$SIDECAR_DIR/laji" "$PACK_DST/resources/bin/laji"
cp -f "$SIDECAR_DIR/liblaji_host.dylib" "$PACK_DST/resources/bin/liblaji_host.dylib"
for f in config.toml local-api-keys.json default-settings.json; do
  cp -f "$IT_SRC/$f" "$PACK_DST/resources/internal-test/$f"
done
rsync -a "$IT_SRC/laji"/ "$PACK_DST/resources/internal-test/laji"/

log "6/6 staged"
du -sh "$PACK_DST" | awk '{print "  pack size: " $1}'
[ -f "$PACK_DST/Laji Code.app/Contents/Info.plist" ] \
  || printf '%s\n' "  note: no 'Laji Code.app' in the pack - electron-builder will copy the folder as-is"
printf '\nDone. Now run: bash scripts/pack/pack-mac.sh --with-code\n'
