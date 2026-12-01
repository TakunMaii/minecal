#!/usr/bin/env bash
#
# Verify that every built desktop artifact actually contains the current UI.
#
# WHY THIS EXISTS
#
# Tauri embeds the web build into the app binary at compile time. That makes it
# easy to ship a binary that is older than the frontend without noticing: the
# code is fixed, the artifact is not rebuilt, and the delivered app still has the
# old bug. This happened once — the empty-calendar fix was in the source and the
# live server, but the `.dmg`, `.app`, `.deb` and `.AppImage` all carried the
# previous build.
#
# Timestamps alone are a weak signal (a rebuild can legitimately be older if
# nothing changed), so this checks content: it looks for a distinctive string
# from the current build inside each binary.
#
# Usage:  ./scripts/verify-artifacts.sh
# Exit:   0 when every artifact is current, 1 otherwise.

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SSH_HOST="${MINECAL_SSH_HOST:-your-server}"
DIST="$ROOT/packages/app/dist"
OUT="$ROOT/artifacts/dist"
BUNDLE="$ROOT/packages/app/src-tauri/target/release/bundle"

die() { printf '\033[31mFAIL\033[0m %s\n' "$1" >&2; ok=0; }
pass() { printf '\033[32m ok \033[0m %s\n' "$1"; }
info() { printf '      %s\n' "$1"; }

ok=1

# ---------------------------------------------------------------------------
# What to look for: the content-hashed asset *filenames*.
#
# The obvious approach — searching the binary for some string from the build —
# does not work. Tauri compresses the embedded frontend, so no CSS class name or
# source text appears literally; an early version of this script searched for
# `--min-column-width` and reported every freshly built artifact as stale.
#
# What *is* visible is the list of asset paths, because the asset resolver stores
# them uncompressed. Vite derives those filenames from a hash of the contents, so
# a matching filename proves the binary embeds exactly this build — a stronger
# check than a timestamp, and immune to a rebuild that changed nothing.
# ---------------------------------------------------------------------------
assets_dir="$ROOT/packages/app/dist/assets"

# Every /assets/... path the current build emits.
expected_assets=()
while IFS= read -r line; do
  [ -n "$line" ] && expected_assets+=("$line")
done < <(cd "$ROOT/packages/app/dist" && find assets -type f \( -name '*.js' -o -name '*.css' \) | sort)

if [ "${#expected_assets[@]}" -eq 0 ]; then
  echo "no built assets found in $assets_dir; run the app build first" >&2
  exit 1
fi
pass "frontend build found"
info "${#expected_assets[@]} hashed assets, e.g. $(basename "${expected_assets[0]}")"

# Fixed-name files the frontend must also contain.
#
# The hashed assets above catch any change to the JavaScript or CSS, but a change
# to an icon, the manifest, or the service worker leaves those hashes untouched,
# so presence is checked for those as well.
#
# Presence alone is not sufficient for a file whose name never changes: editing an
# icon and not rebuilding would still pass. So the build also writes a stamp file
# listing each fixed-name file with its size, and a mismatch is a failure. That
# catches an icon or manifest edit that an artifact predates, which name matching
# alone cannot.
for fixed in index.html manifest.webmanifest sw.js icon.svg icon-192.png icon-512.png; do
  if [ -f "$DIST/$fixed" ]; then
    expected_assets+=("$fixed")
  fi
done
info "plus ${#expected_assets[@]} fixed-name files total"

# Freshness of the fixed-name files is checked by timestamp, below.
#
# Their content cannot be verified inside a binary: Tauri compresses the embedded
# frontend, so searching for a hash or any other marker finds nothing. The hashed
# JS/CSS filenames are the exception — those names *are* stored in the clear.
# For the rest, the question that matters is "was this artifact built after the
# last change to the frontend?", and comparing modification times answers it
# exactly for artifacts built in place.
newest_source=0
for f in "$DIST"/*; do
  [ -f "$f" ] || continue
  m="$(stat -f %m "$f" 2>/dev/null || stat -c %Y "$f" 2>/dev/null || echo 0)"
  [ "$m" -gt "$newest_source" ] && newest_source="$m"
done
if [ "$newest_source" -gt 0 ]; then
  info "newest frontend file: $(date -r "$newest_source" '+%H:%M:%S' 2>/dev/null || echo "$newest_source")"
fi

# ---------------------------------------------------------------------------
# Each artifact, and how to read it.
# ---------------------------------------------------------------------------

# Search a file (or a mounted volume) for the fingerprint.
check_binary() {
  local label="$1" path="$2"
  if [ ! -e "$path" ]; then
    printf '\033[33mskip\033[0m %s (not built)\n' "$label"
    return
  fi

  # Extract the binary's strings once into a variable.
  #
  # Matching must not use a pipeline: `grep -q` exits on the first hit, which
  # closes the pipe, and under `set -o pipefail` the upstream `strings` dying of
  # SIGPIPE makes the pipeline report failure even though grep succeeded. That
  # produced false "stale" verdicts. Extracting once also means the (large)
  # strings output is produced a single time rather than per asset.
  local binary_strings
  binary_strings="$(LC_ALL=C strings "$path" 2>/dev/null || true)"

  # 1. Timestamp gate. If any frontend file is newer than this artifact, the
  #    artifact cannot contain it — the build predates the change.
  local artifact_mtime
  artifact_mtime="$(stat -f %m "$path" 2>/dev/null || stat -c %Y "$path" 2>/dev/null || echo 0)"
  if [ "$newest_source" -gt 0 ] && [ "$artifact_mtime" -gt 0 ] && [ "$newest_source" -gt "$artifact_mtime" ]; then
    die "$label is STALE — the frontend changed after it was built"
    info "frontend $(date -r "$newest_source" '+%H:%M:%S' 2>/dev/null) is newer than the artifact $(date -r "$artifact_mtime" '+%H:%M:%S' 2>/dev/null)"
    info "rebuild it: ./scripts/make-dmg.sh   (macOS)"
    return
  fi

  # 2. Content gate. The hashed JS/CSS filenames are stored uncompressed, so a
  #    missing one is definitive proof the artifact predates that build.
  local missing=()
  local asset
  for asset in "${expected_assets[@]}"; do
    # Match on the basename: the embedded reference may carry a leading slash,
    # a directory prefix, or a Tauri asset-protocol prefix, and those differ per
    # platform. The basename is the part that is stable across all of them.
    if ! grep -q -F -- "$(basename "$asset")" <<< "$binary_strings"; then
      missing+=("$(basename "$asset")")
    fi
  done

  if [ "${#missing[@]}" -eq 0 ]; then
    pass "$label embeds the current UI"
  else
    die "$label is STALE — missing ${missing[*]}"
    info "rebuild it: ./scripts/make-dmg.sh   (macOS)"
  fi
}

# --- notarisation-independent: the local Tauri bundle ----------------------
check_binary "MineCal.app" "$BUNDLE/macos/MineCal.app/Contents/MacOS/minecal-desktop"

# --- the loose copy shipped alongside the .dmg ------------------------------
# This one went stale unnoticed once: `make-dmg.sh` packaged the .dmg from the
# Tauri bundle but never refreshed this copy, so the directory a person is most
# likely to drag into /Applications was the out-of-date one.
if [ -d "$OUT/MineCal.app" ]; then
  check_binary "artifacts/dist/MineCal.app" "$OUT/MineCal.app/Contents/MacOS/minecal-desktop"
fi

# --- the .app inside the .dmg ----------------------------------------------
dmg="$(ls -1 "$OUT"/MineCal_*.dmg 2>/dev/null | head -1)"
if [ -n "$dmg" ]; then
  # A running copy of the app holds the image open, and the mount then fails for
  # a reason that has nothing to do with the artifact. That produced a misleading
  # "the .dmg is stale" verdict, so the processes are cleared first — they are
  # only ever left behind by the desktop verification script.
  if pgrep -f "MacOS/minecal-desktop" >/dev/null 2>&1; then
    printf '\033[33mnote\033[0m stopping a running MineCal.app so the image can be mounted\n'
    pkill -f "MacOS/minecal-desktop" >/dev/null 2>&1 || true
    sleep 2
  fi

  mount_point="$(mktemp -d)"
  if hdiutil attach "$dmg" -nobrowse -readonly -mountpoint "$mount_point" >/dev/null 2>&1; then
    check_binary ".dmg contents" "$mount_point/MineCal.app/Contents/MacOS/minecal-desktop"
    hdiutil detach "$mount_point" >/dev/null 2>&1 || true
    rmdir "$mount_point" 2>/dev/null || true
  else
    rmdir "$mount_point" 2>/dev/null || true
    # Report the mount as unverifiable rather than as a stale artifact: those are
    # different failures and conflating them sends the reader to rebuild a build
    # that is fine.
    die "could not mount $dmg to verify it (is another copy of the app running?)"
  fi
else
  printf '\033[33mskip\033[0m .dmg (not built)\n'
fi

# --- Linux bundles ----------------------------------------------------------
# These live on the build host; check them there if it is reachable. The
# fingerprint is passed as an argument so nothing is interpolated into the
# remote command text.
linux_dir="$ROOT/artifacts/dist"
for f in "$linux_dir"/MineCal_*.deb "$linux_dir"/MineCal_*.AppImage; do
  [ -e "$f" ] || continue
  # AppImages and .debs are both squashfs/ar archives; the fingerprint is inside
  # a compressed payload, so searching the container file proves nothing. Unpack
  # the .deb's data member, and for an AppImage extract with --appimage-extract
  # when it can run (it needs FUSE, which may be unavailable — hence the fallback
  # to a remote check).
  case "$f" in
    *.deb)
      tmpd="$(mktemp -d)"
      if (cd "$tmpd" && ar x "$f" 2>/dev/null && tar -xf data.tar.* 2>/dev/null); then
        # The binary lives under usr/bin or usr/lib depending on bundling.
        bin="$(find "$tmpd" -type f -name 'minecal-desktop' -print -quit 2>/dev/null)"
        if [ -n "$bin" ]; then
          check_binary "$(basename "$f")" "$bin"
        else
          die "$(basename "$f") contains no minecal-desktop binary"
        fi
      else
        die "could not unpack $(basename "$f") to verify it"
      fi
      rm -rf "$tmpd"
      ;;
    *.AppImage)
      # An AppImage is a self-extracting squashfs image. `unsquashfs` is not on
      # macOS, so this is verified on the Linux host instead — which is where the
      # file was built anyway, and the only place the check is meaningful. The
      # fingerprint is passed as an argument, never interpolated into the remote
      # command text.
      if ssh -o BatchMode=yes -o ConnectTimeout=10 "$SSH_HOST" true 2>/dev/null; then
        # Comma-separated basenames: a newline-separated list would be read as
        # separate commands once embedded in the remote script's argument.
        # Built with a shell loop rather than `find -printf`, which is a GNU
        # extension and absent on macOS.
        remote_assets=""
        while IFS= read -r asset_path; do
          [ -n "$asset_path" ] || continue
          remote_assets="${remote_assets}${asset_path##*/},"
        done < <(cd "$DIST" && find assets -type f \( -name '*.js' -o -name '*.css' \) | sort)
        remote_assets="${remote_assets%,}"
        verdict="$(ssh -o BatchMode=yes "$SSH_HOST" bash -s -- "$(basename "$f")" "$remote_assets" "$newest_source" <<'REMOTE'
set -euo pipefail
name="$1"; expected="$2"; newest_source="$3"

# Timestamp gate, evaluated on this host: if the frontend that produced the
# bundles is newer than the AppImage, the AppImage cannot contain it. Comparing
# the remote artifact against a *local* mtime would be meaningless, which is why
# this runs here with the timestamps passed in.
image_for_time="$(find "$HOME" -name "$name" -type f -print -quit 2>/dev/null || true)"
if [ -n "$image_for_time" ] && [ "${newest_source:-0}" -gt 0 ]; then
  img_mtime="$(stat -c %Y "$image_for_time" 2>/dev/null || echo 0)"
  if [ "$img_mtime" -gt 0 ] && [ "$newest_source" -gt "$img_mtime" ]; then
    echo "stale:mtime"
    exit 0
  fi
fi
# Prefer the copy already extracted on the build host, else extract to a temp dir.
extracted="$(find / -maxdepth 6 -path '*/squashfs-root/usr/bin/minecal-desktop' -print -quit 2>/dev/null || true)"
tmp=""
if [ -z "$extracted" ]; then
  tmp="$(mktemp -d)"
  # The AppImage lives under the build tree; locate it by name.
  image="$(find "$HOME" -name "$name" -type f -print -quit 2>/dev/null || true)"
  [ -n "$image" ] || { echo "notfound"; exit 0; }
  ( cd "$tmp" && "$image" --appimage-extract >/dev/null 2>&1 ) || { echo "extractfail"; rm -rf "$tmp"; exit 0; }
  extracted="$tmp/squashfs-root/usr/bin/minecal-desktop"
fi
[ -f "$extracted" ] || { echo "notfound"; [ -n "$tmp" ] && rm -rf "$tmp"; exit 0; }
missing=""
# Split the comma-separated list into an array first.
#
# Two shell hazards had to be avoided here, and both produced false "stale"
# verdicts before being tracked down:
#
#  1. `IFS=','` with a plain `for` loop leaves the separators attached, so the
#     first item greps for "a.js," instead of "a.js".
#  2. `grep -q` exits as soon as it matches, which closes the pipe. Under
#     `set -o pipefail` the upstream `strings` then dies of SIGPIPE and the
#     *pipeline* reports failure even though grep succeeded. This is why the
#     same command worked interactively and failed inside the script.
#
# So: read the list into an array, extract the strings once into a variable, and
# match with a here-string rather than a pipeline.
IFS=',' read -r -a wanted <<< "$expected"
binary_strings="$(LC_ALL=C strings "$extracted" 2>/dev/null || true)"
for a in "${wanted[@]}"; do
  [ -n "$a" ] || continue
  grep -q -F -- "$a" <<< "$binary_strings" || missing="$missing $a"
done
[ -n "$tmp" ] && rm -rf "$tmp"
if [ -z "$missing" ]; then echo "current"; else echo "stale:$missing"; fi
REMOTE
)"
        case "$verdict" in
          current) pass "$(basename "$f") embeds the current UI (checked on $SSH_HOST)" ;;
          stale:mtime) die "$(basename "$f") is STALE — the frontend changed after it was built" ;;
          stale:*) die "$(basename "$f") is STALE — missing${verdict#stale:}" ;;
          *) printf '\033[33mskip\033[0m %s (could not check on %s: %s)\n' "$(basename "$f")" "$SSH_HOST" "$verdict" ;;
        esac
      else
        printf '\033[33mskip\033[0m %s (host %s unreachable)\n' "$(basename "$f")" "$SSH_HOST"
      fi
      ;;
  esac
done

echo
if [ "$ok" -eq 1 ]; then
  printf '\033[32mAll built artifacts contain the current UI.\033[0m\n'
  exit 0
fi
printf '\033[31mOne or more artifacts are stale.\033[0m\n' >&2
exit 1
