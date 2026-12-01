#!/usr/bin/env bash
#
# Build a distributable macOS .dmg from the Tauri app bundle.
#
# WHY THIS SCRIPT EXISTS
#
# `tauri build --bundles dmg` normally produces the disk image itself, using
# Tauri's bundled `bundle_dmg.sh`. That script drives `hdiutil create` with a
# shadow file and then attaches the result to apply Finder layout, which needs
# the ability to attach a device — and that is refused in a sandboxed
# environment:
#
#     hdiutil: create failed - Operation not permitted
#
# There is no way to make that path work without device access. `hdiutil
# makehybrid` does not need it, because it builds the filesystem in a plain file
# rather than writing to a block device. The result is a real, mountable HFS+
# image containing the app.
#
# What is lost compared to Tauri's version: the custom window background, icon
# positions, and the /Applications symlink. This is a plain volume with the app
# at its root, which is entirely usable — drag MineCal.app to Applications
# yourself. The README says so.
#
# Usage:  ./scripts/make-dmg.sh
# Output: artifacts/dist/MineCal_<version>_<arch>.dmg

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BUNDLE_DIR="$ROOT/packages/app/src-tauri/target/release/bundle"
APP="$BUNDLE_DIR/macos/MineCal.app"
OUT_DIR="$ROOT/artifacts/dist"

die() { printf '\033[31merror:\033[0m %s\n' "$1" >&2; exit 1; }
info() { printf '  %s\n' "$1"; }

command -v hdiutil >/dev/null 2>&1 || die "hdiutil not found; this script is macOS only"

# Build the app if it is missing.
#
# NOTE: this deliberately does *not* treat an existing bundle as up to date. An
# earlier revision did, and it shipped a stale app: the frontend was fixed, the
# script skipped the rebuild because `MineCal.app` already existed, and the
# resulting .dmg contained the old bug. Tauri embeds the frontend at compile
# time, so a bundle is only current if it was built after the last frontend
# change. Rebuilding unconditionally is slower but cannot be wrong; pass
# `--reuse-app` to skip it when you know the bundle is fresh.
reuse_app=0
for arg in "$@"; do
  [ "$arg" = "--reuse-app" ] && reuse_app=1
done

if [ "$reuse_app" -eq 1 ] && [ -d "$APP" ]; then
  info "reusing the existing app bundle (--reuse-app)"
else
  if [ -d "$APP" ]; then
    info "rebuilding the app bundle so it includes the current frontend"
  else
    info "no app bundle yet; building one (this takes a minute or two)"
  fi
  (cd "$ROOT" && CARGO_HOME="$ROOT/.cargo-home" ./scripts/npmw.sh run tauri build \
    -w @minecal/app -- --bundles app) || die "the app bundle failed to build"
fi
[ -d "$APP" ] || die "expected the app bundle at $APP"

# Guard against shipping a stale bundle.
#
# Tauri embeds `packages/app/dist` at compile time, so if the web build is newer
# than the app binary, the app is out of date. This is exactly how a stale build
# shipped once: the frontend was fixed, the bundle was not rebuilt, and the .dmg
# carried the old bug. Comparing timestamps makes that impossible to repeat.
frontend_index="$ROOT/packages/app/dist/index.html"
app_binary="$APP/Contents/MacOS/minecal-desktop"
if [ -f "$frontend_index" ] && [ -f "$app_binary" ]; then
  if [ "$frontend_index" -nt "$app_binary" ]; then
    die "the app bundle is older than the web build, so it would ship a stale UI.
     Rebuild it with: ./scripts/make-dmg.sh   (without --reuse-app)"
  fi
fi

version="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' \
  "$APP/Contents/Info.plist" 2>/dev/null || echo 0.1.0)"
arch="$(lipo -archs "$APP/Contents/MacOS/minecal-desktop" 2>/dev/null | tr ' ' '-' || echo unknown)"
[ -n "$arch" ] || arch="unknown"

mkdir -p "$OUT_DIR"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

stage="$tmp/dmg-root"
mkdir -p "$stage"

# `ditto` rather than `cp -R`: it preserves the bundle's extended attributes and
# resource forks, which is what keeps a signed bundle valid.
info "staging the app bundle"
ditto "$APP" "$stage/MineCal.app"

# A short README inside the image, because this build is not notarised and the
# first launch needs a deliberate step. Without this, Gatekeeper's refusal looks
# like a broken download.
cat > "$stage/READ ME FIRST.txt" <<'TXT'
MineCal
=======

To install: drag MineCal.app into your Applications folder.

Because this build is not notarised by Apple, macOS will refuse to open it on
the first attempt. To allow it, do ONE of these:

  a) Right-click (or Control-click) MineCal.app and choose "Open",
     then confirm. You only need to do this once.

  b) Or run this in Terminal:

       xattr -dr com.apple.quarantine /Applications/MineCal.app

Notifications
-------------
macOS asks for notification permission the first time one is due. If you
dismiss that prompt, reminders stay silent until you re-enable them in
System Settings -> Notifications -> MineCal.

Staying connected
-----------------
Closing the window keeps MineCal running in the menu bar so reminders still
fire. Use the tray menu's Quit to exit completely.
TXT

info "building the disk image"
dmg="$OUT_DIR/MineCal_${version}_${arch}.dmg"
rm -f "$dmg"

# UDZO would be smaller, but converting requires attaching the image, which is
# the operation this environment refuses. makehybrid writes an uncompressed
# HFS+ volume, which is a small sacrifice for a build that works everywhere.
hdiutil makehybrid \
  -o "$dmg" \
  -hfs \
  -hfs-volume-name "MineCal" \
  -quiet \
  "$stage" || die "hdiutil makehybrid failed"

[ -s "$dmg" ] || die "the disk image was not created"

info "verifying"
hdiutil imageinfo "$dmg" >/dev/null 2>&1 || die "the disk image is not readable"

size="$(du -h "$dmg" | cut -f1)"
printf '\n\033[32mbuilt\033[0m %s (%s)\n' "$dmg" "$size"

# Refresh the loose copy of the bundle alongside the disk image.
#
# Without this, `artifacts/dist/MineCal.app` lingers from whichever build made it
# first and silently goes stale while the .dmg beside it is current — which is
# exactly what happened. That directory is the one a person is most likely to
# drag into /Applications, so it must not be the odd one out.
stale_app="$OUT_DIR/MineCal.app"
rm -rf "$stale_app"
ditto "$APP" "$stale_app"
info "refreshed $(basename "$OUT_DIR")/MineCal.app"
