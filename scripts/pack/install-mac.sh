#!/usr/bin/env bash
# Install a built Laji Agent dmg on this Mac and clear the quarantine flag.
#
# Why: the dmg is ad-hoc signed (no identity configured in electron-builder.yml), so
# the first launch of a copy that arrived through a download or IM is blocked by
# Gatekeeper with 「移到废纸篓 / 完成」 — an ad-hoc bundle under com.apple.quarantine
# fails validation exactly like a damaged one, and that dialog has no Open button.
# Copying with ditto and then dropping the flag is the manual workaround, applied
# here to the copy in $DEST only: the dmg itself is never modified.
#
# Usage, from anywhere:
#   bash scripts/pack/install-mac.sh                    # newest dmg under apps/laji-agent/release
#   bash scripts/pack/install-mac.sh "release/x.dmg"     # a specific dmg
#   DEST=~/Applications bash scripts/pack/install-mac.sh # per-user install
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$REPO_ROOT"

log() { printf '\n==> %s\n' "$*"; }
die() { printf '\nFAIL: %s\n' "$*" >&2; exit 1; }

[ "$(uname -s)" = "Darwin" ] || die "run this on macOS (uname -s = $(uname -s))"

DEST="${DEST:-/Applications}"
APP_NAME="Laji Agent.app"

DMG="${1:-}"
if [ -z "$DMG" ]; then
  DMG="$(ls -t apps/laji-agent/release/*.dmg 2>/dev/null | head -1 || true)"
  [ -n "$DMG" ] || die "no dmg under apps/laji-agent/release — run scripts/pack/pack-mac.sh first"
fi
[ -f "$DMG" ] || die "no such dmg: $DMG"
log "dmg: $DMG ($(du -h "$DMG" | cut -f1))"

log "mount"
# `hdiutil attach -mountpoint` is deprecated (macOS 27 warns about it), and a fixed
# mount point also collides with an image that Finder already has attached — macOS then
# mounts it under /Volumes and the requested path stays empty. Ask hdiutil where it put
# the image instead of dictating it.
INFO="$(hdiutil attach -plist -readonly -nobrowse -noverify "$DMG" 2>/dev/null)" \
  || die "could not mount $DMG"
MNT="$(printf '%s' "$INFO" | python3 -c '
import plistlib, sys
doc = plistlib.loads(sys.stdin.buffer.read())
for ent in doc.get("system-entities", []):
    if ent.get("mount-point"):
        print(ent["mount-point"])
        break
')"
[ -n "$MNT" ] || die "$DMG mounted nowhere"
trap 'hdiutil detach "$MNT" -force -quiet >/dev/null 2>&1 || true' EXIT
[ -d "$MNT/$APP_NAME" ] || die "$APP_NAME is not inside $DMG"

log "install to $DEST"
mkdir -p "$DEST" || die "$DEST is not writable — rerun with DEST=~/Applications"
# The previous build is parked next to the new one instead of being deleted: a bad
# build can then be put back by hand (Laji data lives in ~/Library, not here).
if [ -d "$DEST/$APP_NAME" ]; then
  rm -rf "$DEST/$APP_NAME.old"
  mv "$DEST/$APP_NAME" "$DEST/$APP_NAME.old"
  log "previous install moved to $DEST/$APP_NAME.old"
fi
ditto "$MNT/$APP_NAME" "$DEST/$APP_NAME" || die "ditto failed"
xattr -dr com.apple.quarantine "$DEST/$APP_NAME" 2>/dev/null || true
[ -z "$(xattr -p com.apple.quarantine "$DEST/$APP_NAME" 2>/dev/null || true)" ] \
  || die "com.apple.quarantine is still set on $DEST/$APP_NAME"

log "verify"
codesign --verify --deep --strict "$DEST/$APP_NAME" >/dev/null 2>&1 \
  || die "the copied bundle does not verify — the dmg is damaged, rebuild it"
VERSION="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' \
  "$DEST/$APP_NAME/Contents/Info.plist" 2>/dev/null || echo unknown)"
log "installed $APP_NAME $VERSION ($(du -sh "$DEST/$APP_NAME" | cut -f1)), quarantine cleared"
printf '\nlaunch with: open -a "%s"\n' "$DEST/$APP_NAME"
