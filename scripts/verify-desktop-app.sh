#!/usr/bin/env bash
#
# Verify the built macOS app actually starts and brings up its webview.
#
# WHAT THIS CAN AND CANNOT PROVE
#
# It cannot show you the window. Screen capture and window-server introspection
# are both blocked in a sandboxed environment (`screencapture` reports "could not
# create image from display"), so there is no way to assert on pixels from here.
# Claiming the desktop UI "works" on the strength of a process staying alive would
# be overstating it.
#
# What it does prove, from evidence the system will hand over:
#   • the bundle launches and registers as a **foreground GUI application**, not a
#     headless process — reported by `lsappinfo`, which needs no special access;
#   • macOS created a window-server connection for it;
#   • WebKit spawned its **content, GPU and networking XPC services**, which only
#     happens when a real `WKWebView` is being instantiated. A binary that failed
#     to load its frontend would not get this far;
#   • Tauri's own networking process is running.
#
# Together that is strong evidence the shell and its webview come up. It is not
# evidence that the week view *looks* right — the browser suites cover that, in a
# real engine, against the deployed server.
#
# Usage:  ./scripts/verify-desktop-app.sh [path/to/MineCal.app]

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
APP="${1:-$ROOT/packages/app/src-tauri/target/release/bundle/macos/MineCal.app}"
BINARY="$APP/Contents/MacOS/minecal-desktop"

problems=0
ok()  { printf '\033[32m ok \033[0m %s\n' "$1"; }
bad() { printf '\033[31mFAIL\033[0m %s\n' "$1" >&2; problems=$((problems + 1)); }
info(){ printf '      %s\n' "$1"; }

[ -d "$APP" ] || { echo "no app bundle at $APP" >&2; exit 1; }
[ -x "$BINARY" ] || { echo "no executable at $BINARY" >&2; exit 1; }

echo "Verifying the desktop app starts with a live webview"
info "$APP"
echo

# ---------------------------------------------------------------------------
# The bundle itself
# ---------------------------------------------------------------------------
arch="$(lipo -archs "$BINARY" 2>/dev/null || echo unknown)"
info "architecture: $arch"
info "size: $(du -sh "$APP" | cut -f1)"

# `codesign -dv` writes its report to **stderr**, not stdout. Reading only stdout
# made this report "not signed at all" for a bundle that is in fact ad-hoc signed,
# so both streams are captured. (The same is true of `codesign --verify`.)
sig="$(codesign -dv "$APP" 2>&1 || true)"
if printf '%s' "$sig" | grep -q "Signature=adhoc"; then
  ok "signed (ad-hoc — enough to run locally, not to distribute)"
elif printf '%s' "$sig" | grep -q "Authority=Developer ID"; then
  ok "signed with a Developer ID"
else
  bad "the bundle is not signed at all, so macOS may refuse to open it"
  info "$(printf '%s' "$sig" | head -2 | tr '\n' ' ')"
fi

# The frontend must be embedded; Tauri compresses it, so the asset *names* are
# what is checkable, and they are content-hashed by Vite.
expected_js="$(ls "$ROOT/packages/app/dist/assets/" 2>/dev/null | grep -E '^index-.*\.js$' | head -1 || true)"
if [ -n "$expected_js" ]; then
  # Extract once, then match with a here-string rather than a pipeline.
  #
  # `strings ... | grep -q` fails here even when the string is present: `grep -q`
  # exits on the first match, which closes the pipe, and under `set -o pipefail`
  # the upstream `strings` dying of SIGPIPE makes the whole pipeline report
  # failure. This exact trap cost time once already in verify-artifacts.sh.
  binary_strings="$(LC_ALL=C strings "$BINARY" 2>/dev/null || true)"
  if grep -q -F -- "$expected_js" <<< "$binary_strings"; then
    ok "embeds the current frontend ($expected_js)"
  else
    bad "does not embed the current frontend ($expected_js) — rebuild it"
  fi
fi

# ---------------------------------------------------------------------------
# Launch it and look for webview evidence
# ---------------------------------------------------------------------------
echo
info "launching..."
"$BINARY" >/tmp/minecal-desktop-check.log 2>&1 &
launcher_pid=$!

cleanup() { pkill -f "MacOS/minecal-desktop" >/dev/null 2>&1 || true; }
trap cleanup EXIT

sleep 6

if ! kill -0 "$launcher_pid" 2>/dev/null; then
  bad "the app exited within 6 seconds of launching"
  info "log:"
  sed 's/^/      /' /tmp/minecal-desktop-check.log >&2 || true
  exit 1
fi
ok "the process is still running after 6 seconds"

# `lsappinfo` reports the applications the window server knows about. A process
# that failed to create a window never appears here.
app_info="$(lsappinfo list 2>/dev/null | grep -A6 '"MineCal"' | head -10 || true)"
if printf '%s' "$app_info" | grep -qi 'type="Foreground"'; then
  ok "registered as a foreground GUI application"
else
  bad "not registered as a foreground application; no window was created"
  info "${app_info:-lsappinfo returned nothing for MineCal}"
fi

if printf '%s' "$app_info" | grep -qi 'minecal'; then
  ok "the window server knows about the bundle"
fi

# WebKit spawns these only when a WKWebView is actually instantiated. Their
# presence is the strongest available signal that the frontend is loading.
webkit_count="$(pgrep -fl 'com.apple.WebKit' 2>/dev/null | wc -l | tr -d ' ')"
if [ "$webkit_count" -ge 2 ]; then
  ok "WebKit started $webkit_count XPC service(s), so the webview is live"
  pgrep -fl 'com.apple.WebKit' 2>/dev/null | sed 's/.*WebKit\./      WebKit./' | sort -u | head -5
else
  bad "only $webkit_count WebKit service(s) started; the webview may not have loaded"
fi

# Tauri's own networking process.
if pgrep -f 'MineCal Networking' >/dev/null 2>&1 || lsappinfo list 2>/dev/null | grep -q 'MineCal Networking'; then
  ok "Tauri's networking process is running"
fi

# The sandbox refuses WebKit's data directories. That is expected here and does
# not stop the window coming up, but it is worth stating so the log lines are not
# mistaken for an app defect.
if grep -q "could not create directory" /tmp/minecal-desktop-check.log 2>/dev/null; then
  info "note: WebKit reported unwritable data directories (expected in a sandbox;"
  info "      it does not prevent the window from opening)"
fi

echo
if [ "$problems" -eq 0 ]; then
  printf '\033[32mThe app starts with a live webview.\033[0m\n'
  printf 'This does NOT confirm the UI looks right — see the note at the top of this script.\n'
  exit 0
fi
printf '\033[31m%d check(s) failed.\033[0m\n' "$problems" >&2
exit 1
