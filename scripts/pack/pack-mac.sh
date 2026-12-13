#!/usr/bin/env bash
# Build the macOS dmg for Laji Agent.
#
# Usage, from anywhere:
#   ./scripts/pack/pack-mac.sh                       # host arch, Agent only
#   ./scripts/pack/pack-mac.sh --with-code           # host arch, with embedded Laji Code
#   ./scripts/pack/pack-mac.sh --x64 --with-code     # Intel dmg
#   ./scripts/pack/pack-mac.sh --arm64 --with-code   # Apple Silicon dmg
#   ./scripts/pack/pack-mac.sh --both --with-code    # both dmgs, one run
#
# `--with-code` runs scripts/pack/stage-code-mac.sh first (gulp darwin min, 30-90 min per
# arch on a first run) so the dmg embeds Code the same way the Windows "(with Code)"
# installer does. Every other argument is forwarded to electron-builder
# (e.g. --publish never).
#
# Default packaged configuration matches the Windows installer: the bundle is rebuilt from
# build/clean (blank config.toml + clean default settings + the two Auto credentials) and
# carries no skills / experts / rules. `--with-dev-data` keeps whatever is staged in
# pack/internal-test instead (dev parity, internal only - same as -WithDevData on Windows).
#
# An Apple Silicon dmg can be built on an Intel Mac and vice versa: the Code pack is
# packaged per arch by gulp, and the Rust sidecars are cross compiled with
# `cargo build --target`. The rebuilt native addons (Code's own and the Agent's node-pty)
# are rebuilt with @electron/rebuild for the target arch, so `--both` produces two
# self-contained dmgs.
#
# Everything needed is inside this bundle: sources, crates, the staged internal-test
# data (config.toml + API keys + default settings + skills/experts) and this script.
# Nothing from the Windows build path is required.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$REPO_ROOT"

log() { printf '\n==> %s\n' "$*"; }
die() { printf '\nFAIL: %s\n' "$*" >&2; exit 1; }

# gulp / electron-builder open thousands of files; the macOS default soft limit (256)
# aborts the Code bundling step with EMFILE.
raise_fd_limit() {
  local want
  want="$(sysctl -n kern.maxfilesperproc 2>/dev/null || echo 10240)"
  ulimit -n "$want" 2>/dev/null || ulimit -n 10240 2>/dev/null || true
}
raise_fd_limit

# The feed is baked into `app-update.yml` as `${NERVE_UPDATE_URL}/${os}` and electron-builder
# expands `${os}` to `mac`. Unset, the URL stays relative and main/updater.ts disables
# auto-update (`feedProblem`), so default to the same web root the Windows build uses.
: "${NERVE_UPDATE_URL:=https://www.ahatec.com.cn/laji}"
export NERVE_UPDATE_URL

# npm registry for the build's own installs. registry.npmjs.org periodically stalls from
# CN networks (EIDLETIMEOUT at the native-binding step, which kills the whole build);
# override with NPM_REGISTRY=https://registry.npmmirror.com when that happens.
: "${NPM_REGISTRY:=https://registry.npmjs.org/}"
export NPM_REGISTRY

# `--with-code` and the arch flags are ours; everything else goes to electron-builder.
WITH_CODE=0
WITH_DEV_DATA=0
ARCHS=()
EB_ARGS=()
for arg in "$@"; do
  case "$arg" in
    --with-code)     WITH_CODE=1 ;;
    --with-dev-data) WITH_DEV_DATA=1 ;;
    --both)      ARCHS=(x64 arm64) ;;
    --x64)       ARCHS+=("x64") ;;
    --arm64)     ARCHS+=("arm64") ;;
    *)           EB_ARGS+=("$arg") ;;
  esac
done
if [ "${#ARCHS[@]}" -eq 0 ]; then
  if [ "$(uname -m)" = "arm64" ]; then ARCHS=(arm64); else ARCHS=(x64); fi
fi
# de-duplicate, keep the order the user gave
DEDUPED=()
for a in "${ARCHS[@]}"; do
  case " ${DEDUPED[*]-} " in
    *" $a "*) ;;
    *)        DEDUPED+=("$a") ;;
  esac
done
ARCHS=("${DEDUPED[@]}")

triple_for() {
  case "$1" in
    x64)   printf 'x86_64-apple-darwin' ;;
    arm64) printf 'aarch64-apple-darwin' ;;
  esac
}
# electron-builder's output folder: release/mac for the host arch, release/mac-<arch> else.
app_dir_for() {
  case "$1" in
    arm64) printf 'release/mac-arm64' ;;
    x64)   printf 'release/mac' ;;
  esac
}

log "0/6 platform and toolchain (arch: ${ARCHS[*]})"
[ "$(uname -s)" = "Darwin" ] || die "run this on macOS (uname -s = $(uname -s))"
command -v node  >/dev/null 2>&1 || die "node not found - install Node 22: brew install node@22"
command -v npm   >/dev/null 2>&1 || die "npm not found"
command -v cargo >/dev/null 2>&1 || die "cargo not found - install Rust: https://rustup.rs"
xcode-select -p  >/dev/null 2>&1 || die "Xcode Command Line Tools missing - run: xcode-select --install"

NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
[ "$NODE_MAJOR" -ge 22 ] || die "Node $(node -v) is too old; the renderer toolchain needs Node >= 22 (vite 8 / rolldown)"
log "node $(node -v), cargo $(cargo --version | awk '{print $2}'), $(sw_vers -productVersion)"

log "1/6 npm dependencies"
# The lockfile in this bundle was generated behind a private npm mirror
# (nrm.recloud.com.cn), which does not resolve outside that network. Rewrite those
# URLs to the public registry first, then install strictly from the lockfile.
if grep -q 'nrm\.recloud\.com\.cn' package-lock.json 2>/dev/null; then
  log "lockfile points at a private mirror; rewriting resolved URLs to registry.npmjs.org"
  sed -i.bak 's#http://nrm\.recloud\.com\.cn:8081/repository/npm-all/#https://registry.npmjs.org/#g' package-lock.json
  rm -f package-lock.json.bak
fi
npm ci --registry="$NPM_REGISTRY" --no-audit --no-fund || {
  # The lockfile was generated on Windows, where two npm optional-dependency bugs had to be
  # worked around by pinning the platform bindings as *regular* deps:
  #   root            @rolldown/binding-win32-x64-msvc
  #   apps/vscode-extension  @rollup/rollup-win32-x64-msvc
  # npm then refuses to install on darwin with EBADPLATFORM. --force skips the platform check;
  # rollup/rolldown still load their own darwin optional bindings at runtime.
  log "strict npm ci failed (EBADPLATFORM from the win32 pins) - retrying with --force"
  npm ci --force --registry="$NPM_REGISTRY" --no-audit --no-fund
}

# Same npm bug (npm/cli#4828) the Windows script works around, mirrored: the lockfile was
# generated on win32, so the darwin native bindings are never fetched. vite/rolldown load
# them at build time and die with "Cannot find module @rollup/rollup-darwin-x64".
# Both darwin arches are installed: the build itself always runs on the host arch.
log "install darwin native bindings (rollup + rolldown, both arches)"
npm install @rollup/rollup-darwin-x64 @rollup/rollup-darwin-arm64 \
            @rolldown/binding-darwin-x64 @rolldown/binding-darwin-arm64 \
  --no-save --force --no-audit --no-fund --registry="$NPM_REGISTRY" \
  || die "could not install the darwin native bindings"

log "2/6 bundled internal-test data"
IT="apps/laji-agent/pack/internal-test"
CLEAN="apps/laji-agent/build/clean"
for f in config.toml local-api-keys.json default-settings.json; do
  [ -f "$IT/$f" ] || die "missing $IT/$f - it should be part of this bundle"
done
[ -d "$IT/laji" ] || die "missing $IT/laji - it should be part of this bundle"

# Same default as build-windows.ps1: a shipped dmg must not inherit this machine. The
# clean template owns config.toml and the settings; only the two `NERVE_MODEL_AUTO_*`
# credentials survive (the built-in Auto profiles are useless without them); the staged
# skills / experts / rules are dropped so a fresh install starts empty. The superseded
# files are parked under build/dev-backup/ - NOT inside internal-test, because
# electron-builder copies that whole directory into the dmg.
if [ "$WITH_DEV_DATA" = "1" ]; then
  log "internal-test: dev data kept (--with-dev-data)"
else
  for f in config.toml default-settings.json; do
    [ -f "$CLEAN/$f" ] || die "missing clean template $CLEAN/$f"
  done
  BACKUP="apps/laji-agent/build/dev-backup/$(date +%Y%m%d-%H%M%S)"
  mkdir -p "$BACKUP"
  cp -f "$IT/config.toml" "$IT/default-settings.json" "$IT/local-api-keys.json" "$BACKUP"/
  cp -a "$IT/laji" "$BACKUP/laji"
  log "internal-test: previous staged data saved to $BACKUP"

  cp -f "$CLEAN/config.toml" "$IT/config.toml"
  cp -f "$CLEAN/default-settings.json" "$IT/default-settings.json"
  node -e '
    const fs = require("fs");
    const file = process.argv[1];
    const doc = JSON.parse(fs.readFileSync(file, "utf8"));
    const kept = {};
    for (const k of Object.keys(doc)) if (k.startsWith("NERVE_MODEL_AUTO_")) kept[k] = doc[k];
    if (Object.keys(kept).length === 0) {
      console.error("no NERVE_MODEL_AUTO_* key in " + file);
      process.exit(1);
    }
    fs.writeFileSync(file, JSON.stringify(kept, null, 4) + "\n");
  ' "$IT/local-api-keys.json" \
    || die "$IT/local-api-keys.json carries no NERVE_MODEL_AUTO_* key - the shipped auto models would install without a credential"
  # `-exec ... \;` rather than `+`: macOS find only grew `+` support recently.
  find "$IT/laji" -mindepth 1 -maxdepth 1 -exec rm -rf {} \;
  log "internal-test: clean template (blank config.toml, clean settings, Auto keys only, no laji/ payload)"
fi
log "internal-test: $(find "$IT/laji" -mindepth 1 -maxdepth 1 | wc -l | tr -d ' ') entries under laji/"

log "3/6 electron main + preload + renderer"
( cd apps/laji-agent && npm run build )

# Electron and the dmg/Code tooling are fetched from GitHub; npmmirror keeps copies for
# networks where that download crawls. Override by exporting either variable first.
: "${ELECTRON_MIRROR:=https://npmmirror.com/mirrors/electron/}"
: "${ELECTRON_BUILDER_BINARIES_MIRROR:=https://npmmirror.com/mirrors/electron-builder-binaries/}"
export ELECTRON_MIRROR ELECTRON_BUILDER_BINARIES_MIRROR

# app-builder-lib's blockmap writer uses require(); @noble/hashes v2+ is ESM-only and
# throws ERR_REQUIRE_ESM at the very end of an hour-long build. Pin the CJS 1.x copy
# and drop the nested v2 so resolution finds ours (same fix as build-windows.ps1).
log "pin @noble/hashes@1.8.0 for electron-builder"
npm install @noble/hashes@1.8.0 --no-save --no-audit --no-fund --force
rm -rf node_modules/app-builder-lib/node_modules/@noble/hashes

# electron-builder.yml has no `mac:` section at all: the mac sidecars (laji,
# liblaji_host.dylib), the embedded Laji Code pack, packs/ and templates/ are declared
# only in the combined config. Without this flag the dmg ships the Agent alone while
# every step above still reports success.
EB_CONFIG=electron-builder.yml
if [ "$WITH_CODE" = "1" ]; then EB_CONFIG=electron-builder.combined.yml; fi

TOTAL="${#ARCHS[@]}"
IDX=0
for ARCH in "${ARCHS[@]}"; do
  IDX=$((IDX + 1))
  TRIPLE="$(triple_for "$ARCH")"
  APP_SUB="$(app_dir_for "$ARCH")"
  log "4/6 [$ARCH $IDX/$TOTAL] rust sidecars (cargo build --release --target $TRIPLE)"
  if [ "$TRIPLE" != "$(rustc -vV | awk '/^host:/{print $2}')" ]; then
    rustup target add "$TRIPLE" >/dev/null 2>&1 || die "could not add rust target $TRIPLE"
  fi
  cargo build --release --target "$TRIPLE" -p laji -p laji-host
  for f in laji liblaji_host.dylib; do
    [ -f "target/$TRIPLE/release/$f" ] || die "missing target/$TRIPLE/release/$f"
  done
  # electron-builder.combined.yml points at target/release unconditionally (that path is
  # also what dev runs use), so hand it the binaries for this arch.
  install -m 755 "target/$TRIPLE/release/laji" target/release/laji
  install -m 755 "target/$TRIPLE/release/liblaji_host.dylib" target/release/liblaji_host.dylib
  log "sidecars ($ARCH): $(file -b "target/release/laji" | cut -c1-40)"

  log "5/6 [$ARCH $IDX/$TOTAL] node-pty for the bundled Electron ABI"
  ( cd apps/laji-agent && LAJI_NATIVE_ARCH="$ARCH" npm run rebuild:native )

  if [ "$WITH_CODE" = "1" ]; then
    log "5b/6 [$ARCH $IDX/$TOTAL] stage the embedded Laji Code pack (gulp darwin-$ARCH min)"
    bash "$REPO_ROOT/scripts/pack/stage-code-mac.sh" --"$ARCH"
  fi

  log "6/6 [$ARCH $IDX/$TOTAL] electron-builder --mac --$ARCH ($EB_CONFIG)"
  # Signing identity. Squirrel.Mac validates a downloaded update against the *running*
  # app's designated requirement. An ad-hoc signature (`-`) pins that requirement to the
  # build's own CDHash, so it can never match a later build -- every update dies with
  # "did not pass validation" (seen in the 2.0.10 -> 2.0.11 field logs). A fixed
  # self-signed identity keeps the requirement on `identifier + certificate leaf`,
  # which is stable across versions and architectures. Set LAJI_SIGN_IDENTITY /
  # LAJI_SIGN_KEYCHAIN to override; the certificate is created by
  # scripts/pack/mac-sign-identity.sh and lives in its own keychain so ssh builds do
  # not need the login keychain unlocked.
  SIGN_IDENTITY="${LAJI_SIGN_IDENTITY:-Laji Agent Self-Signed}"
  SIGN_KEYCHAIN="${LAJI_SIGN_KEYCHAIN:-$HOME/laji-certs/sign.keychain-db}"
  SIGN_ARG="-c.mac.identity=-"
  export CSC_IDENTITY_AUTO_DISCOVERY=false
  FOUND_IDENTITY=0
  if [ -f "$SIGN_KEYCHAIN" ]; then
    IDENTITIES="$(security find-identity -v -p codesigning "$SIGN_KEYCHAIN" 2>/dev/null || true)"
    case "$IDENTITIES" in
      *"$SIGN_IDENTITY"*) FOUND_IDENTITY=1 ;;
    esac
  fi
  if [ "$FOUND_IDENTITY" = 1 ]; then
    security unlock-keychain -p "$(cat "$(dirname "$SIGN_KEYCHAIN")/keychain-pass.txt")" \
      "$SIGN_KEYCHAIN" 2>/dev/null || true
    export CSC_KEYCHAIN="$SIGN_KEYCHAIN"
    SIGN_ARG="-c.mac.identity=$SIGN_IDENTITY"
    log "signing identity: $SIGN_IDENTITY ($SIGN_KEYCHAIN)"
  else
    log "WARN no fixed signing identity in $SIGN_KEYCHAIN -- signing ad-hoc, this build can NOT auto-update"
  fi
  ( cd apps/laji-agent && npx electron-builder --mac --"$ARCH" --config "$EB_CONFIG" \
      "$SIGN_ARG" ${EB_ARGS[@]+"${EB_ARGS[@]}"} )
  # electron-builder rewrites latest-mac.yml from scratch for every arch, so keep this
  # run's copy: the merge below turns them back into one two-arch manifest.
  cp "apps/laji-agent/release/latest-mac.yml" "apps/laji-agent/release/latest-mac-$ARCH.yml" \
    || die "electron-builder produced no latest-mac.yml for $ARCH"

  log "verify the packaged app ($ARCH)"
  APP_DIR="$(ls -d "apps/laji-agent/$APP_SUB/Laji.app" 2>/dev/null | head -1 || true)"
  [ -n "$APP_DIR" ] || die "electron-builder finished but $APP_SUB/Laji.app is missing"
  RES="$APP_DIR/Contents/Resources"
  for f in bin/laji bin/liblaji_host.dylib internal-test/config.toml \
           internal-test/local-api-keys.json internal-test/default-settings.json; do
    [ -e "$RES/$f" ] || die "packaged app is missing Resources/$f"
  done
  # A clean build ships no bundled laji payload (same rule as build-windows.ps1), and
  # electron-builder drops the emptied directory from the app altogether — which is fine:
  # main/ensure-bundled-laji-data.ts seeds nothing when internal-test/laji is absent.
  # What must never happen is dev skills/experts/rules riding along in a release.
  if [ -d "$RES/internal-test/laji" ]; then
    LAJI_ITEMS="$(find "$RES/internal-test/laji" -mindepth 1 ! -name '.gitkeep' | wc -l | tr -d ' ')"
    [ "$LAJI_ITEMS" = 0 ] \
      || die "packaged app ships $LAJI_ITEMS dev asset(s) under Resources/internal-test/laji"
  fi
  [ -d "$RES/templates/skill-packs" ] || die "packaged app is missing Resources/templates/skill-packs"
  [ -d "$RES/packs/pluginhub" ]       || die "packaged app is missing Resources/packs/pluginhub"
  # 本地插件构建产物不得进包：`packs/plugins/laji-pet` 是 3.7 GB 的 Python 工作区，
  # 排除规则漏掉一次，dmg 就从几百 MB 变成 3.5 GB（见 electron-builder.yml 的 filter）。
  [ ! -e "$RES/packs/plugins/laji-pet" ] \
    || die "packaged app ships the laji-pet workspace (Resources/packs/plugins/laji-pet)"
  log "packs/plugins in the app: $(du -sh "$RES/packs/plugins" 2>/dev/null | cut -f1 || echo absent)"
  if [ "$WITH_CODE" = "1" ]; then
    [ -f "$RES/laji-code/resources/app/product.json" ] \
      || die "packaged app is missing embedded laji-code (Resources/laji-code)"
  fi
  log "arch check: $(file -b "$RES/bin/laji" | cut -c1-40)"
  case "$ARCH" in
    x64)   file -b "$RES/bin/laji" | grep -q 'x86_64' || die "bin/laji is not x86_64" ;;
    arm64) file -b "$RES/bin/laji" | grep -q 'arm64'  || die "bin/laji is not arm64" ;;
  esac
  log "packaged resources ok ($ARCH): $(du -sh "$RES" | cut -f1) under $RES"
done

if [ "$TOTAL" -gt 1 ]; then
  log "merge latest-mac.yml (${ARCHS[*]})"
  python3 "$REPO_ROOT/scripts/pack/merge-mac-yml.py" apps/laji-agent/release "${ARCHS[@]}" \
    || die "could not merge latest-mac.yml into a two-arch manifest"
fi

log "artifacts"
ls -lh apps/laji-agent/release/*.dmg 2>/dev/null || die "electron-builder finished but no .dmg under apps/laji-agent/release"
( cd apps/laji-agent && shasum -a 256 release/*.dmg )

printf '\nDone. %s dmg(s) above. Install with: open "<the .dmg>"\n' "${#ARCHS[@]}"
