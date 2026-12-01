#!/usr/bin/env bash
#
# deploy.sh — push MineCal to your-server and bring the systemd user service up.
#
# Run this ON THE MAC, from anywhere inside the repo:
#
#     ./deploy/deploy.sh              # full deploy
#     ./deploy/deploy.sh --no-build   # skip the frontend build (server-only change)
#     ./deploy/deploy.sh --dry-run    # show what would be sent, upload nothing
#
# Safe to re-run: it is idempotent, and it never regenerates an existing token.
#
# ---------------------------------------------------------------------------
# WHY tar OVER ssh, AND NOT rsync OR git
#
# rsync is not installed on your-server and installing it needs sudo, so it is out.
#
# git would normally be the right tool, but this checkout is NOT a git
# repository (`git rev-parse --is-inside-work-tree` -> "not a git repository"),
# so there is no commit to push and nothing for the server to pull.
#
# That leaves tar over ssh: present on both ends, no daemon, no privileges. The
# tree is a few MB once caches are excluded, so a full re-upload each time is
# cheaper than engineering an incremental sync.
#
# The transfer is two steps — tarball to $HOME, then a script that unpacks it —
# rather than piping tar straight into `ssh "bash -s"`. Those two would fight
# over stdin: a here-doc for the script and a pipe for the tarball cannot share
# one stream, and the here-doc would silently win, leaving the remote shell to
# read a tar archive as a shell script.
#
# ---------------------------------------------------------------------------
# WHY EVERY REMOTE SCRIPT IS A TOP-LEVEL HERE-DOC IN ITS OWN FILE
#
# macOS still ships bash 3.2 as /bin/bash (verified on this machine: 3.2.57).
# In bash 3.2 a here-document nested inside a command substitution is
# mis-parsed when its body contains `case` patterns terminated by `;;`, failing
# with "syntax error near unexpected token `;;'". An earlier revision of this
# script built its remote scripts with `var=$(cat <<EOF ...)` and only parsed by
# luck, because none of them happened to contain a `case`. Rather than depend on
# that luck, every remote script here is written with a top-level here-doc into
# a temp file, syntax-checked locally, and then fed to ssh on stdin.
#
# Remote values (paths, ports) are passed as POSITIONAL ARGUMENTS rather than
# interpolated into the script text, so no path is ever re-parsed as shell code.
# ---------------------------------------------------------------------------

set -euo pipefail

# Stop macOS tar creating `._name` AppleDouble sidecars.
#
# These accompany any file carrying extended attributes. They are invisible here
# and actively harmful on Linux: a build on the server failed with
#   failed to read file 'capabilities/._default.json':
#   stream did not contain valid UTF-8
# because Tauri globbed the capabilities directory and tried to parse the sidecar
# as JSON. Disabling them at the source is more reliable than excluding them
# afterwards, so the tar excludes below are only a second line of defence.
export COPYFILE_DISABLE=1

readonly SSH_HOST="${MINECAL_SSH_HOST:-your-server}"
# NOTE: the literal $HOME below is deliberate. It is embedded into a remote
# command, where it must expand on the server, not here.
readonly REMOTE_ROOT='$HOME/Projects/minecal-server'
readonly BACKUP_ROOT='$HOME/Projects/.minecal-deploy-backups'
readonly DB_DIR='$HOME/.local/share/minecal'
readonly SERVICE_NAME="minecal-server"
readonly HEALTH_URL="http://127.0.0.1:8477/api/health"
readonly EXPECTED_PORT="8477"
readonly BACKUP_KEEP=3

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
readonly SCRIPT_DIR
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
readonly REPO_ROOT

DO_BUILD=1
DO_UPLOAD=1

# ---------------------------------------------------------------------------
# output
# ---------------------------------------------------------------------------

if [[ -t 1 ]]; then
  C_RESET=$'\033[0m'; C_BOLD=$'\033[1m'; C_RED=$'\033[31m'
  C_GREEN=$'\033[32m'; C_YELLOW=$'\033[33m'; C_BLUE=$'\033[34m'
else
  C_RESET=''; C_BOLD=''; C_RED=''; C_GREEN=''; C_YELLOW=''; C_BLUE=''
fi
readonly C_RESET C_BOLD C_RED C_GREEN C_YELLOW C_BLUE

step() { printf '%s==>%s %s\n' "$C_BLUE$C_BOLD" "$C_RESET" "$*"; }
info() { printf '    %s\n' "$*"; }
ok()   { printf '%s  ok%s %s\n' "$C_GREEN" "$C_RESET" "$*"; }
warn() { printf '%swarn%s %s\n' "$C_YELLOW" "$C_RESET" "$*" >&2; }
die()  { printf '%sFAIL%s %s\n' "$C_RED$C_BOLD" "$C_RESET" "$*" >&2; exit 1; }

usage() { sed -n '3,10p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0; }

for arg in "$@"; do
  case "$arg" in
    --no-build) DO_BUILD=0 ;;
    --dry-run)  DO_UPLOAD=0; DO_BUILD=0 ;;
    -h|--help)  usage ;;
    *) die "unknown argument: $arg (try --help)" ;;
  esac
done

WORK="$(mktemp -d "${TMPDIR:-/tmp}/minecal-deploy.XXXXXX")"
cleanup() { rm -rf "$WORK"; }
trap cleanup EXIT

# ---------------------------------------------------------------------------
# preflight — fail before touching the server
# ---------------------------------------------------------------------------

step "Preflight"

command -v ssh >/dev/null 2>&1 || die "ssh not found on this machine"
command -v tar >/dev/null 2>&1 || die "tar not found on this machine"

[[ -f "$REPO_ROOT/package-lock.json" ]] \
  || die "no package-lock.json in $REPO_ROOT — is this really the MineCal repo root?"
[[ -f "$REPO_ROOT/packages/server/src/index.ts" ]] \
  || die "packages/server/src/index.ts not found under $REPO_ROOT"

# BatchMode=yes makes ssh fail rather than prompt, so a non-passwordless key is
# caught now instead of halfway through.
ssh -o BatchMode=yes -o ConnectTimeout=15 "$SSH_HOST" true 2>/dev/null \
  || die "cannot ssh to '$SSH_HOST' non-interactively (host alias or key problem)"
ok "ssh $SSH_HOST reachable"

remote_node="$(ssh -o BatchMode=yes "$SSH_HOST" 'command -v node || true')"
[[ -n "$remote_node" ]] || die "node not found on $SSH_HOST"
info "remote node: $remote_node ($(ssh -o BatchMode=yes "$SSH_HOST" 'node -v'))"

# The unit pins an absolute node path. If node ever moves the unit would point at
# a stale binary and the restart would fail confusingly, so say so loudly.
if [[ "$remote_node" != "/usr/bin/node" ]]; then
  warn "node is at $remote_node, but the systemd unit pins /usr/bin/node."
  warn "Update ExecStart in deploy/systemd/minecal-server.service, then re-run."
fi

ssh -o BatchMode=yes "$SSH_HOST" 'command -v npm >/dev/null 2>&1' || die "npm not found on $SSH_HOST"
ssh -o BatchMode=yes "$SSH_HOST" 'command -v openssl >/dev/null 2>&1' || die "openssl not found on $SSH_HOST"
ok "remote npm and openssl present"

# ---------------------------------------------------------------------------
# 1. package the working tree
# ---------------------------------------------------------------------------

step "Packaging the working tree"

# Exclusions and why:
#   node_modules  rebuilt remotely. Never shipped: the Mac is arm64 and the
#                 server x86_64, so native binaries (esbuild, rollup) would be
#                 the wrong architecture.
#   dist          rebuilt remotely.
#   .npm-cache, .cargo-home, target   machine-local caches, hundreds of MB.
#   .playwright   macOS Chromium downloads (~586 MB!). Wrong architecture,
#                 useless on a headless server, and pure upload cost. This one
#                 matters: without it the payload is ~617 MB instead of ~3 MB.
#   .env          NEVER shipped — it holds the live token, and overwriting it
#                 would de-authorise every paired client.
#   *.db*         a stray local database must never replace the live one.
#
# deploy/ is deliberately NOT excluded: the server needs the units and docs it
# contains, and this script installs the unit from the uploaded tree.
TAR_EXCLUDES=(
  --exclude='./node_modules'
  --exclude='./node_modules/*'
  --exclude='./packages/*/node_modules'
  --exclude='./packages/*/node_modules/*'
  --exclude='./packages/*/dist'
  --exclude='./packages/*/dist/*'
  --exclude='./dist'
  --exclude='./.git'
  --exclude='./.npm-cache'
  --exclude='./.cargo-home'
  --exclude='./.playwright'
  # Verification screenshots and their report. Useful locally, pure upload cost
  # on a headless server.
  --exclude='./artifacts'
  --exclude='./artifacts/*'
  # `target` is listed with and without the trailing /* because tar
  # implementations differ on whether excluding a directory name also drops its
  # contents. Belt and braces keeps ~2.4 GB of Rust build output off the wire.
  --exclude='./packages/app/src-tauri/target'
  --exclude='./packages/app/src-tauri/target/*'
  --exclude='./packages/app/src-tauri/gen'
  --exclude='./packages/app/src-tauri/gen/*'
  --exclude='./target'
  --exclude='./target/*'
  --exclude='./.env'
  --exclude='./.env.*'
  --exclude='./*.db'
  --exclude='./*.db-wal'
  --exclude='./*.db-shm'
  --exclude='./.DS_Store'
  --exclude='*.log'
  # AppleDouble sidecar files.
  #
  # macOS tar writes a `._name` companion for every file that carries extended
  # attributes. They are invisible on the Mac and fatal on Linux: they land next
  # to real files and get read as content. This actually happened — a build on
  # the server failed with
  #   failed to read file 'capabilities/._default.json':
  #   stream did not contain valid UTF-8
  # because Tauri globbed the capabilities directory and found the sidecar.
  # Setting COPYFILE_DISABLE=1 stops tar creating them at all (see below); these
  # excludes are the second line of defence.
  --exclude='._*'
  --exclude='*/._*'
)

payload_files="$(cd "$REPO_ROOT" && tar "${TAR_EXCLUDES[@]}" -cf - . 2>/dev/null | tar -tf - | wc -l | tr -d ' ')"
payload_bytes="$(cd "$REPO_ROOT" && tar "${TAR_EXCLUDES[@]}" -cf - . 2>/dev/null | wc -c | tr -d ' ')"
info "files to upload: $payload_files ($((payload_bytes / 1024)) KiB)"

# A guard rather than a comment: if a future cache directory (a new browser
# download, a model, a build cache) is added to the repo and not excluded, the
# upload silently becomes enormous. Failing here is cheap; pushing hundreds of
# megabytes over a home connection is not.
readonly MAX_PAYLOAD_BYTES=$((64 * 1024 * 1024))
if [[ "$payload_bytes" -gt "$MAX_PAYLOAD_BYTES" ]]; then
  warn "payload is $((payload_bytes / 1024 / 1024)) MiB, which is larger than expected."
  warn "Something big is probably not excluded. Inspect it with:"
  warn "  tar ${TAR_EXCLUDES[*]} -cf - . | tar -tvf - | sort -k3 -n -r | head"
  die "refusing to upload an unexpectedly large payload (override by editing MAX_PAYLOAD_BYTES)"
fi

if [[ "$DO_UPLOAD" -eq 0 ]]; then
  warn "--dry-run: stopping before touching the server"
  exit 0
fi

# ---------------------------------------------------------------------------
# write the remote scripts
# ---------------------------------------------------------------------------

stage_script="$WORK/stage.sh"
install_script="$WORK/install.sh"
build_script="$WORK/build.sh"
env_script="$WORK/env.sh"
units_script="$WORK/units.sh"
wait_script="$WORK/wait.sh"

# --- stage: unpack, back up the old tree, swap the new one in --------------
# $1 = remote root   $2 = backup root   $3 = payload path   $4 = how many backups to keep
cat > "$stage_script" <<'REMOTE'
set -euo pipefail

REMOTE_ROOT="$1"
BACKUP_ROOT="$2"
PAYLOAD="$3"
BACKUP_KEEP="$4"
STAGING="$REMOTE_ROOT.staging.$$"

cleanup() { rm -f "$PAYLOAD"; }
trap cleanup EXIT

# A truncated or missing payload must never become the live tree.
test -s "$PAYLOAD" || { echo "payload is empty or missing: $PAYLOAD" >&2; exit 1; }

rm -rf "$STAGING"
mkdir -p "$STAGING"
tar -xf "$PAYLOAD" -C "$STAGING"

# Third line of defence against macOS AppleDouble sidecars.
#
# `deploy.sh` sets COPYFILE_DISABLE=1 and excludes `._*`, but a payload produced
# some other way (a manual `scp -r`, an older checkout, a different tar) could
# still arrive with them. They are never legitimate content, and they break
# builds: Tauri globs `capabilities/` and parsed `._default.json` as JSON,
# failing with "stream did not contain valid UTF-8". Deleting them here means the
# failure cannot recur regardless of how the archive was made.
find "$STAGING" -name '._*' -type f -delete 2>/dev/null || true
find "$STAGING" -name '.DS_Store' -type f -delete 2>/dev/null || true

test -f "$STAGING/packages/server/src/index.ts" \
  || { echo "payload is missing packages/server/src/index.ts" >&2; exit 1; }

# Keep a copy of the outgoing tree (without node_modules) so a bad deploy can be
# compared against the previous one. There is no git checkout on the server, so
# this is the only rollback-adjacent artefact that exists.
if [ -f "$REMOTE_ROOT/package.json" ]; then
  mkdir -p "$BACKUP_ROOT"
  STAMP=$(date +%Y%m%d-%H%M%S)
  PREV="$BACKUP_ROOT/$STAMP"
  mkdir -p "$PREV"
  tar -cf - -C "$REMOTE_ROOT" --exclude='./node_modules' --exclude='./.npm-cache' . \
    | tar -xf - -C "$PREV"
  echo "backup: $PREV"
  # Keep only the newest BACKUP_KEEP, newest first.
  ls -1dt "$BACKUP_ROOT"/*/ 2>/dev/null | tail -n +$((BACKUP_KEEP + 1)) | xargs -r rm -rf
fi

mkdir -p "$REMOTE_ROOT"
OLD="$REMOTE_ROOT.old.$$"
mv "$REMOTE_ROOT" "$OLD"
mv "$STAGING" "$REMOTE_ROOT"

# Carry over what the payload intentionally does not contain. Uses `if` rather
# than `[ ... ] && ...`, because a false test as the final command of a script
# under `set -e` returns a failing status and would abort the deploy.
if [ -d "$OLD/node_modules" ]; then
  mv "$OLD/node_modules" "$REMOTE_ROOT/node_modules"
  echo "  carried over node_modules"
fi
if [ -f "$OLD/.env" ]; then
  mv "$OLD/.env" "$REMOTE_ROOT/.env"
  echo "  carried over .env (token preserved)"
fi

# The repo's .npmrc pins npm's cache to ./.npm-cache (a workspace-local path, so
# installs work where $HOME is read-only). That makes the cache part of the tree
# that gets replaced — and because the payload excludes .npm-cache, npm would see
# an empty cache after every deploy and re-download the entire dependency graph.
# Carrying the old cache across the swap makes repeat deploys take seconds instead
# of minutes. Safe to lose: npm treats a cache miss as a re-download, so this is a
# speed optimisation, never a correctness requirement.
if [ -d "$OLD/.npm-cache" ]; then
  mv "$OLD/.npm-cache" "$REMOTE_ROOT/.npm-cache"
  echo "  carried over .npm-cache"
fi
rm -rf "$OLD"

echo "swapped into $REMOTE_ROOT"
REMOTE

# --- install dependencies ---------------------------------------------------
# $1 = remote root
cat > "$install_script" <<'REMOTE'
set -euo pipefail
REMOTE_ROOT="$1"
cd "$REMOTE_ROOT"

# npm ci rather than npm install: there is a lockfile, so ci is reproducible and
# fails loudly if the lockfile and package.json disagree. It is also idempotent,
# which is what a re-runnable deploy needs.
#
# --include=dev is REQUIRED: vite and @vitejs/plugin-react are devDependencies,
# so if the server ever has NODE_ENV=production the build would fail with a
# confusing "vite: not found".
if [ -f package-lock.json ]; then
  echo "using npm ci"
  npm ci --include=dev --no-audit --no-fund
else
  echo "using npm install (no lockfile found)"
  npm install --include=dev --no-audit --no-fund
fi
echo "done: node $(node -v), npm $(npm -v)"
REMOTE

# --- build the frontend -----------------------------------------------------
# $1 = remote root
cat > "$build_script" <<'REMOTE'
set -euo pipefail
REMOTE_ROOT="$1"
cd "$REMOTE_ROOT"

# Emits packages/app/dist, which MINECAL_STATIC_DIR points at. It must exist
# before the service restarts, or the server starts in API-only mode and the
# browser gets a 404 at /.
npm run build -w @minecal/app
test -f packages/app/dist/index.html \
  || { echo "build did not produce packages/app/dist/index.html" >&2; exit 1; }
echo "built $(find packages/app/dist -type f | wc -l | tr -d ' ') files into packages/app/dist"
REMOTE

# --- .env: create once, never overwrite the token ---------------------------
# $1 = remote root   $2 = port
cat > "$env_script" <<'REMOTE'
set -euo pipefail
REMOTE_ROOT="$1"
PORT="$2"
cd "$REMOTE_ROOT"

ENV_FILE=".env"
DB_DIR="$HOME/.local/share/minecal"
STATIC_DIR="$REMOTE_ROOT/packages/app/dist"

if [ -f "$ENV_FILE" ]; then
  echo "existing .env found — verifying, NOT overwriting"

  if ! grep -q '^MINECAL_TOKEN=' "$ENV_FILE"; then
    echo "ERROR: .env exists but has no MINECAL_TOKEN. Refusing to guess." >&2
    exit 1
  fi

  # Length check, because the server hard-fails below 16 characters.
  TOKEN_LEN=$(sed -n 's/^MINECAL_TOKEN=//p' "$ENV_FILE" | head -1 | wc -c | tr -d ' ')
  TOKEN_LEN=$((TOKEN_LEN - 1))
  if [ "$TOKEN_LEN" -lt 16 ]; then
    echo "ERROR: MINECAL_TOKEN is only $TOKEN_LEN chars; the server needs >= 16." >&2
    echo "       See deploy/README.md -> 'Rotating the token'." >&2
    exit 1
  fi
  echo "  token present ($TOKEN_LEN chars)"
else
  echo "no .env — generating one with a fresh token"
  mkdir -p "$DB_DIR"

  # -hex 32 gives 64 characters from 32 random bytes. Hex is used rather than
  # base64 deliberately: it is comfortably over the 16-character minimum, and its
  # alphabet [0-9a-f] cannot collide with anything systemd or a shell might treat
  # specially in a KEY=value file, so there is no quoting question at all.
  TOKEN=$(openssl rand -hex 32 | tr -d '\n')

  umask 077
  cat > "$ENV_FILE" <<ENVEOF
# MineCal server configuration.
# Generated by deploy/deploy.sh. Read by systemd via EnvironmentFile=.
# Do not commit this file, and never let a deploy overwrite it: the token below
# is the only credential every paired client holds.

# Generated with: openssl rand -hex 32
MINECAL_TOKEN=$TOKEN

# The tunnel dials this from the same machine, so loopback is correct and the
# port never faces the network (UFW allows only 22 from outside).
MINECAL_HOST=127.0.0.1
MINECAL_PORT=$PORT

MINECAL_DB=$DB_DIR/minecal.db

# The built web client, served from the same origin as the API.
MINECAL_STATIC_DIR=$STATIC_DIR

# Correct behind the Cloudflare tunnel: it terminates TLS and sets
# X-Forwarded-For, so the server logs the real client address.
MINECAL_TRUST_PROXY=true

MINECAL_LOG_LEVEL=info
MINECAL_POLL_TIMEOUT=25
ENVEOF
  chmod 600 "$ENV_FILE"
  echo "  wrote $ENV_FILE with a fresh token (mode 600)"
fi

# Append only keys that are genuinely absent; never rewrite an existing line.
add_missing() {
  if ! grep -q "^$1=" "$ENV_FILE"; then
    printf '%s=%s\n' "$1" "$2" >> "$ENV_FILE"
    echo "  added $1"
  fi
}
add_missing MINECAL_HOST "127.0.0.1"
add_missing MINECAL_PORT "$PORT"
add_missing MINECAL_DB "$DB_DIR/minecal.db"
add_missing MINECAL_STATIC_DIR "$STATIC_DIR"
add_missing MINECAL_TRUST_PROXY "true"

# Fix a too-loose mode rather than only complaining about it.
chmod 600 "$ENV_FILE"
echo "  .env ready"
REMOTE

# --- install the systemd user units ----------------------------------------
# $1 = remote root
cat > "$units_script" <<'REMOTE'
set -euo pipefail
REMOTE_ROOT="$1"

mkdir -p "$HOME/.config/systemd/user"
install -Dm644 "$REMOTE_ROOT/deploy/systemd/minecal-server.service" \
  "$HOME/.config/systemd/user/minecal-server.service"
echo "  installed minecal-server.service"

# The tunnel needs a one-time interactive login, so it may not be set up yet.
# Install its unit only when the config exists; never fail the deploy over it.
if [ -f "$HOME/.cloudflared/config.yml" ]; then
  install -Dm644 "$REMOTE_ROOT/deploy/systemd/cloudflared.service" \
    "$HOME/.config/systemd/user/cloudflared.service"
  echo "  installed cloudflared.service"
else
  echo "  skipped cloudflared.service (no ~/.cloudflared/config.yml yet)"
fi

systemctl --user daemon-reload
echo "  daemon-reload done"
REMOTE

# --- restart and wait for health -------------------------------------------
# $1 = service name   $2 = health url
cat > "$wait_script" <<'REMOTE'
set -euo pipefail
SERVICE="$1"
HEALTH_URL="$2"

if ! systemctl --user cat "$SERVICE" >/dev/null 2>&1; then
  echo "NO_UNIT"
  exit 1
fi

# Idempotent: on a first deploy this enables the unit (so it returns at login)
# and starts it; later deploys just start an already-enabled unit.
systemctl --user enable --now "$SERVICE" >/dev/null 2>&1 || true

# A crash loop exhausts StartLimitBurst and leaves the unit "failed", where a
# plain restart does nothing. Clearing the failed state first makes re-running
# the deploy the fix, rather than requiring the operator to know about
# reset-failed.
systemctl --user reset-failed "$SERVICE" 2>/dev/null || true
systemctl --user restart "$SERVICE"

for _ in $(seq 1 80); do
  STATE=$(systemctl --user is-active "$SERVICE" 2>/dev/null || true)
  if [ "$STATE" = "failed" ]; then
    echo "SERVICE_FAILED"
    exit 1
  fi
  if curl -fsS --max-time 2 "$HEALTH_URL" >/dev/null 2>&1; then
    echo "HEALTHY"
    exit 0
  fi
  sleep 0.25
done

echo "HEALTH_TIMEOUT (state=$(systemctl --user is-active "$SERVICE" 2>/dev/null || echo unknown))"
exit 1
REMOTE

# Parse-check every generated script with the LOCAL shell before any of them is
# sent. Cheap, and it turns a quoting accident into an immediate local error
# instead of a confusing remote one.
for script in "$stage_script" "$install_script" "$build_script" "$env_script" "$units_script" "$wait_script"; do
  if ! syntax_err="$(bash -n "$script" 2>&1)"; then
    printf '%s\n' "$syntax_err" >&2
    die "internal error: generated remote script does not parse: $script"
  fi
done
ok "generated remote scripts parse cleanly"

# ---------------------------------------------------------------------------
# 2. upload, then stage and swap
# ---------------------------------------------------------------------------

step "Uploading to $SSH_HOST"

payload_name="minecal-deploy-payload.$$.tar"
remote_payload='$HOME/'"$payload_name"

info "sending $payload_files files..."
if ! (cd "$REPO_ROOT" && tar "${TAR_EXCLUDES[@]}" -cf - .) \
      | ssh -o BatchMode=yes "$SSH_HOST" "cat > \"$remote_payload\""; then
  ssh -o BatchMode=yes "$SSH_HOST" "rm -f \"$remote_payload\"" 2>/dev/null || true
  die "upload failed"
fi
ok "payload transferred"

step "Staging and swapping on the server"

if ! ssh -o BatchMode=yes "$SSH_HOST" \
      "bash -s -- \"$REMOTE_ROOT\" \"$BACKUP_ROOT\" \"$remote_payload\" $BACKUP_KEEP" \
      < "$stage_script"; then
  die "staging/swap failed on the server (the live tree was left as it was)"
fi
ok "tree staged and swapped in"

# ---------------------------------------------------------------------------
# 3. install dependencies
# ---------------------------------------------------------------------------

step "Installing dependencies on the server"

ssh -o BatchMode=yes "$SSH_HOST" "bash -s -- \"$REMOTE_ROOT\"" < "$install_script" \
  || die "remote dependency install failed"
ok "dependencies installed"

# ---------------------------------------------------------------------------
# 4. build the frontend
# ---------------------------------------------------------------------------

if [[ "$DO_BUILD" -eq 1 ]]; then
  step "Building the frontend on the server"
  ssh -o BatchMode=yes "$SSH_HOST" "bash -s -- \"$REMOTE_ROOT\"" < "$build_script" \
    || die "remote frontend build failed"
  ok "frontend built"
else
  warn "--no-build: leaving the existing packages/app/dist in place"
fi

# ---------------------------------------------------------------------------
# 5. .env
# ---------------------------------------------------------------------------

step "Ensuring .env exists"

ssh -o BatchMode=yes "$SSH_HOST" "bash -s -- \"$REMOTE_ROOT\" $EXPECTED_PORT" < "$env_script" \
  || die "could not ensure .env on the server"

# ---------------------------------------------------------------------------
# 6. systemd user units
# ---------------------------------------------------------------------------

step "Installing systemd user units"

ssh -o BatchMode=yes "$SSH_HOST" "bash -s -- \"$REMOTE_ROOT\"" < "$units_script" \
  || die "failed to install systemd user units"
ok "units installed"

# ---------------------------------------------------------------------------
# 7. restart and wait for health
# ---------------------------------------------------------------------------

step "Restarting $SERVICE_NAME and waiting for /api/health"

results="$WORK/wait-results"
if ssh -o BatchMode=yes "$SSH_HOST" \
     "bash -s -- \"$SERVICE_NAME\" \"$HEALTH_URL\"" < "$wait_script" > "$results" 2>&1; then
  ok "service active and /api/health responding"
  health_body="$(ssh -o BatchMode=yes "$SSH_HOST" "curl -fsS --max-time 5 $HEALTH_URL" 2>/dev/null || true)"
  [[ -n "$health_body" ]] && info "$health_body"
else
  printf '%s\n' "$(cat "$results")" >&2
  printf '\n%s--- last 60 journal lines for %s ---%s\n' "$C_YELLOW" "$SERVICE_NAME" "$C_RESET" >&2
  ssh -o BatchMode=yes "$SSH_HOST" "journalctl --user -u $SERVICE_NAME -n 60 --no-pager" >&2 || true
  die "deployment did not become healthy (journal above)"
fi

# ---------------------------------------------------------------------------
# 8. report
# ---------------------------------------------------------------------------

step "Deployed"

# Read-only sanity check on the bind address. Not fatal: ss output varies, and
# reporting a false alarm as a failure would be worse than reporting it loudly.
port_check="$(ssh -o BatchMode=yes "$SSH_HOST" "ss -ltnH 2>/dev/null | grep -F ':$EXPECTED_PORT ' || true")"
if [[ -n "$port_check" ]]; then
  info "listening: $(tr -s ' ' <<<"$port_check" | head -3)"
  if grep -qE "(0\.0\.0\.0|\*|\[::\]):$EXPECTED_PORT$" <<<"$port_check"; then
    warn "port $EXPECTED_PORT looks bound to all interfaces, not just loopback."
    warn "Check MINECAL_HOST in the remote .env — it should be 127.0.0.1."
  fi
else
  warn "no listener seen on port $EXPECTED_PORT (health passed, so likely an ss quirk)"
fi

cat <<EOF

Next:
  logs     ssh $SSH_HOST 'journalctl --user -u $SERVICE_NAME -f'
  verify   ./deploy/verify-remote.sh
  tunnel   deploy/cloudflared/minecal-tunnel.md  (one-time interactive login)

If this was a first deploy, read the generated token to pair your clients:
  ssh $SSH_HOST 'sed -n "s/^MINECAL_TOKEN=//p" ~/Projects/minecal-server/.env'
It is never printed by this script and never regenerated on later deploys.
EOF
