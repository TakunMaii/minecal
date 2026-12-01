#!/usr/bin/env bash
#
# verify-remote.sh — assert that the MineCal deployment on your-server is healthy.
#
#     ./deploy/verify-remote.sh                # full check (includes the tunnel)
#     ./deploy/verify-remote.sh --skip-tunnel  # server only, before the tunnel exists
#     ./deploy/verify-remote.sh --host other   # different ssh alias
#
# Exits 0 only if every REQUIRED check passes. Warnings never affect the exit
# code; they are things worth knowing that are not necessarily wrong.
#
# All checks run remotely in a single SSH round trip, so the report is a
# consistent snapshot rather than a series of samples taken seconds apart.
#
# The remote script is written with a TOP-LEVEL here-document and sent as the
# remote shell's stdin. It is deliberately NOT built with `var=$(cat <<EOF ...)`
# — see the note above build_remote_script() for why that distinction matters.
#
# Nothing here prints the auth token: the check reports only its LENGTH.

set -uo pipefail

SSH_HOST="${MINECAL_SSH_HOST:-your-server}"
SERVICE_NAME="minecal-server"
PORT="8477"
SKIP_TUNNEL=0

usage() { sed -n '3,11p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0; }

while [[ $# -gt 0 ]]; do
  case "$1" in
    --skip-tunnel) SKIP_TUNNEL=1; shift ;;
    --host) SSH_HOST="${2:?--host needs a value}"; shift 2 ;;
    -h|--help) usage ;;
    *) printf 'verify-remote.sh: unknown argument: %s (try --help)\n' "$1" >&2; exit 2 ;;
  esac
done

if [[ -t 1 ]]; then
  C_RESET=$'\033[0m'; C_BOLD=$'\033[1m'; C_RED=$'\033[31m'
  C_GREEN=$'\033[32m'; C_YELLOW=$'\033[33m'; C_BLUE=$'\033[34m'; C_DIM=$'\033[2m'
else
  C_RESET=''; C_BOLD=''; C_RED=''; C_GREEN=''; C_YELLOW=''; C_BLUE=''; C_DIM=''
fi

printf '%sMineCal deployment check%s  host=%s  service=%s\n\n' \
  "$C_BOLD" "$C_RESET" "$SSH_HOST" "$SERVICE_NAME"

# ---------------------------------------------------------------------------
# working directory + cleanup
# ---------------------------------------------------------------------------

WORK="$(mktemp -d "${TMPDIR:-/tmp}/minecal-verify.XXXXXX")"
cleanup() { rm -rf "$WORK"; }
trap cleanup EXIT

# ---------------------------------------------------------------------------
# reachability first — everything else depends on it
# ---------------------------------------------------------------------------

if ! ssh -o BatchMode=yes -o ConnectTimeout=15 "$SSH_HOST" true 2>/dev/null; then
  printf '  %s[FAIL]%s %s\n' "$C_RED" "$C_RESET" "cannot ssh to '$SSH_HOST' non-interactively"
  printf '\n%sCannot continue without SSH.%s Check the host alias and key.\n' "$C_RED" "$C_RESET" >&2
  exit 1
fi

# ---------------------------------------------------------------------------
# build the remote check script
#
# WHY A TOP-LEVEL HERE-DOC AND NOT `remote=$(cat <<'EOF' ... EOF)`:
#
# macOS still ships bash 3.2 as /bin/bash (verified: 3.2.57). In bash 3.2,
# a here-document nested inside a command substitution is mis-parsed when its
# body contains `case` patterns terminated by `;;` — it fails with
# "syntax error near unexpected token `;;'". That would make this script
# un-runnable on the very machine it is meant to be run from, so the here-doc is
# kept at the top level and redirected into ssh instead.
#
# This is not theoretical: the first version of this file used `$(cat <<EOF)`
# and failed to parse at all on this Mac.
# ---------------------------------------------------------------------------

REMOTE_CHECKS="$WORK/remote-checks.sh"

cat > "$REMOTE_CHECKS" <<'REMOTE'
# Remote MineCal checks. Runs ON your-server via `bash -s`.
#
# Deliberately does NOT use `set -e`: a failing check must emit a FAIL line and
# let the report continue, not abort everything at the first problem.
PORT="$1"; SERVICE="$2"; ROOT="$3"; SKIP="$4"

emit() { printf '%s\t%s\t%s\n' "$1" "$2" "$3"; }

# --- node ------------------------------------------------------------------
if command -v node >/dev/null 2>&1; then
  emit ok "node present" "$(command -v node) $(node -v 2>/dev/null)"
else
  emit fail "node present" "node is not on PATH"
fi

# --- user systemd instance -------------------------------------------------
sysstate=$(systemctl --user is-system-running 2>/dev/null || true)
case "$sysstate" in
  running|degraded) emit ok "user systemd" "$sysstate" ;;
  "") emit fail "user systemd" "no reply from the user manager (session bus missing?)" ;;
  *) emit fail "user systemd" "state=$sysstate" ;;
esac

# --- unit installed --------------------------------------------------------
if systemctl --user cat "$SERVICE" >/dev/null 2>&1; then
  emit ok "unit installed" "$(systemctl --user show -p FragmentPath --value "$SERVICE" 2>/dev/null)"
else
  emit fail "unit installed" "no such user unit: $SERVICE"
fi

# --- service active --------------------------------------------------------
state=$(systemctl --user is-active "$SERVICE" 2>/dev/null || true)
if [ "$state" = "active" ]; then
  emit ok "service active" "active"
else
  emit fail "service active" "state=${state:-unknown}"
fi

# --- service enabled -------------------------------------------------------
# With Linger=no this does not mean "survives logout", but an unenabled unit also
# will not come back when the desktop session restarts, which is worth knowing.
enabled=$(systemctl --user is-enabled "$SERVICE" 2>/dev/null || true)
if [ "$enabled" = "enabled" ]; then
  emit ok "service enabled" "enabled (starts at login)"
else
  emit warn "service enabled" "${enabled:-unknown} — will not return at next login"
fi

# --- what is actually executed ---------------------------------------------
emit info "exec" "$(systemctl --user show -p ExecStart --value "$SERVICE" 2>/dev/null || echo unknown)"

# --- port: listening, and on loopback only ---------------------------------
# `ss -ltnH` omits the header; $4 is the local address:port for listeners.
locals=$(ss -ltnH 2>/dev/null | awk -v port="$PORT" '$4 ~ (":" port "$") { print $4 }')
if [ -z "$locals" ]; then
  emit fail "port $PORT" "nothing is listening on $PORT"
else
  wildcard=$(printf '%s\n' "$locals" | grep -cE "^(0\.0\.0\.0|\*|\[::\]):$PORT$")
  loopback=$(printf '%s\n' "$locals" | grep -cE "^(127\.0\.0\.1|\[::1\]):$PORT$")
  flat=$(printf '%s ' $locals)
  if [ "$wildcard" -gt 0 ]; then
    emit fail "port $PORT scope" "BOUND TO ALL INTERFACES ($flat) — should be 127.0.0.1 only"
  elif [ "$loopback" -gt 0 ]; then
    emit ok "port $PORT scope" "loopback only ($flat)"
  else
    emit warn "port $PORT scope" "listening but on an unexpected address: $flat"
  fi
fi

# --- /api/health -----------------------------------------------------------
body=$(curl -fsS --max-time 5 "http://127.0.0.1:$PORT/api/health" 2>/dev/null || true)
if [ -z "$body" ]; then
  emit fail "api health" "no response from http://127.0.0.1:$PORT/api/health"
elif printf '%s' "$body" | grep -q '"ok":true'; then
  emit ok "api health" "$body"
else
  emit fail "api health" "unexpected body: $body"
fi

# --- web client actually served --------------------------------------------
# The server serves static files only when MINECAL_STATIC_DIR exists, so this
# distinguishes "API only" from "the app is reachable".
rootcode=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "http://127.0.0.1:$PORT/" 2>/dev/null || true)
if [ "$rootcode" = "200" ]; then
  emit ok "web client" "GET / -> 200"
else
  emit warn "web client" "GET / -> ${rootcode:-no response} (server may be API-only)"
fi

# --- token configured (length only, never the value) -----------------------
envfile="$ROOT/.env"
if [ -f "$envfile" ]; then
  len=$(sed -n 's/^MINECAL_TOKEN=//p' "$envfile" | head -1 | wc -c | tr -d ' ')
  len=$((len - 1))
  if [ "$len" -ge 16 ]; then
    emit ok "token configured" "$len chars in .env (value not shown)"
  else
    emit fail "token configured" "only $len chars; the server requires >= 16"
  fi
else
  emit fail "token configured" "no $envfile"
fi

# --- frontend build present -------------------------------------------------
if [ -f "$ROOT/packages/app/dist/index.html" ]; then
  emit ok "frontend built" "$(find "$ROOT/packages/app/dist" -type f 2>/dev/null | wc -l | tr -d ' ') files in packages/app/dist"
else
  emit warn "frontend built" "no packages/app/dist/index.html — the web client is not deployed"
fi

# --- tunnel -----------------------------------------------------------------
if [ "$SKIP" = "1" ]; then
  emit skip "tunnel" "skipped (--skip-tunnel)"
else
  cf="$HOME/.local/bin/cloudflared"
  if [ -x "$cf" ]; then
    emit ok "cloudflared" "$("$cf" --version 2>/dev/null | head -1)"
  elif command -v cloudflared >/dev/null 2>&1; then
    cf=$(command -v cloudflared)
    emit ok "cloudflared" "$("$cf" --version 2>/dev/null | head -1)"
  else
    cf=""
    emit fail "cloudflared" "not found in ~/.local/bin or on PATH"
  fi

  cfg="$HOME/.cloudflared/config.yml"
  if [ -f "$cfg" ]; then
    if [ -n "$cf" ] && vout=$("$cf" tunnel --config "$cfg" ingress validate 2>&1); then
      emit ok "tunnel config" "ingress validate: OK"
    else
      emit fail "tunnel config" "ingress validate failed: ${vout:-cloudflared unavailable}"
    fi
  else
    emit fail "tunnel config" "no $cfg (run the cloudflared runbook first)"
  fi

  # Running is checked two ways: the systemd unit, and the process table. Either
  # says the tunnel is up, but they mean different things, so the distinction is
  # reported rather than flattened.
  tstate=$(systemctl --user is-active cloudflared 2>/dev/null || true)
  tprocs=$(ps -eo args= 2>/dev/null | grep -c '[c]loudflared .*tunnel.*run')
  if [ "$tstate" = "active" ]; then
    emit ok "tunnel running" "cloudflared.service is active"
  elif [ "$tprocs" -gt 0 ]; then
    emit warn "tunnel running" "process present but cloudflared.service is inactive (not systemd-managed)"
  else
    emit fail "tunnel running" "not running (cloudflared.service=${tstate:-unknown}, matching processes=0)"
  fi

  # A running process is not the same as a CONNECTED tunnel. cloudflared holds
  # long-lived TCP connections to the Cloudflare edge on port 7844, so an
  # established connection there is direct evidence of connectivity.
  #
  # NOTE the field numbers: in `ss -tn` the columns are
  #   <state> <recv-q> <send-q> <local addr:port> <peer addr:port>
  # cloudflared dials OUT to the edge, so 7844 is the PEER port and lives in
  # field 5, not field 4. Verified against real `ss -tnH` output on your-server:
  # an established SSH connection shows the server's own port in $4 and the
  # remote port in $5.
  conns=$(ss -tnH 2>/dev/null | awk '$1 == "ESTAB" { print $5 }' | grep -c ':7844$')
  if [ "$conns" -gt 0 ]; then
    emit ok "tunnel connected" "$conns established connection(s) to the edge on 7844"
  else
    emit warn "tunnel connected" "no established connections to the edge on 7844"
  fi
fi

# --- linger (documented caveat, informational) ------------------------------
linger=$(loginctl show-user "$(id -un)" -p Linger --value 2>/dev/null || echo unknown)
if [ "$linger" = "yes" ]; then
  emit info "linger" "enabled — user services start at boot and survive logout"
else
  emit info "linger" "Linger=$linger — user services stop when the user logs out (see README)"
fi

exit 0
REMOTE

# Parse-check the generated script locally before sending it. This is cheap and
# turns a remote quoting accident into an immediate, obvious local error.
if ! syntax_err="$(bash -n "$REMOTE_CHECKS" 2>&1)"; then
  printf '  %s[FAIL]%s internal error: the generated remote script does not parse\n' \
    "$C_RED" "$C_RESET" >&2
  printf '%s\n' "$syntax_err" >&2
  exit 1
fi

# ---------------------------------------------------------------------------
# run the checks: one SSH round trip, script fed on stdin
# ---------------------------------------------------------------------------

RESULTS="$WORK/results"

# The path is passed as a literal string -- the remote script does not expand it,
# it only ever uses it inside its own "$ROOT/..." expansions. Passing '$HOME/...'
# here would hand the remote script the five characters "$HOME" as a directory
# name, so the token and frontend checks would fail even on a healthy deploy.
# The remote user's home is /home/user (verified), and systemd's %h agrees.
REMOTE_ROOT="/home/user/Projects/minecal-server"

if ! ssh -o BatchMode=yes -o ConnectTimeout=20 "$SSH_HOST" \
      "bash -s -- '$PORT' '$SERVICE_NAME' '$REMOTE_ROOT' '$SKIP_TUNNEL'" \
      < "$REMOTE_CHECKS" > "$RESULTS" 2>&1; then
  printf '  %s[FAIL]%s the remote check script did not complete\n\n' "$C_RED" "$C_RESET"
  # Show whatever the remote produced; it is the actual cause.
  sed 's/^/    /' "$RESULTS" >&2
  exit 1
fi

# ---------------------------------------------------------------------------
# render the report
# ---------------------------------------------------------------------------

if [[ ! -s "$RESULTS" ]]; then
  printf '  %s[FAIL]%s the remote check produced no output\n' "$C_RED" "$C_RESET"
  exit 1
fi

fail_count=0
warn_count=0
ok_count=0

while IFS=$'\t' read -r status name detail; do
  [[ -z "${status:-}" ]] && continue
  case "$status" in
    ok)
      printf '  %s[ ok ]%s %-18s %s\n' "$C_GREEN" "$C_RESET" "$name" "$detail"
      ok_count=$((ok_count + 1))
      ;;
    fail)
      printf '  %s[FAIL]%s %-18s %s\n' "$C_RED" "$C_RESET" "$name" "$detail"
      fail_count=$((fail_count + 1))
      ;;
    warn)
      printf '  %s[warn]%s %-18s %s\n' "$C_YELLOW" "$C_RESET" "$name" "$detail"
      warn_count=$((warn_count + 1))
      ;;
    info)
      printf '  %s[info]%s %-18s %s\n' "$C_BLUE" "$C_RESET" "$name" "$detail"
      ;;
    skip)
      printf '  %s[skip]%s %-18s %s\n' "$C_DIM" "$C_RESET" "$name" "$detail"
      ;;
    *)
      # Anything unrecognised is shown raw rather than dropped: it is usually a
      # shell error from the remote side, which is exactly what you need to see.
      printf '  %s[ ?? ]%s %s\n' "$C_YELLOW" "$C_RESET" "$status $name $detail"
      ;;
  esac
done < "$RESULTS"

# ---------------------------------------------------------------------------
# summary
# ---------------------------------------------------------------------------

printf '\n'
if [[ "$fail_count" -eq 0 ]]; then
  printf '%s%s %d checks passed%s' "$C_GREEN$C_BOLD" "HEALTHY:" "$ok_count" "$C_RESET"
  [[ "$warn_count" -gt 0 ]] && printf ' (%d warning(s) — see above)' "$warn_count"
  printf '\n'
  if [[ "$SKIP_TUNNEL" -eq 1 ]]; then
    printf '%sTunnel checks skipped; re-run without --skip-tunnel once it is set up.%s\n' "$C_DIM" "$C_RESET"
  fi
  exit 0
fi

printf '%s%s %d check(s) failed%s' "$C_RED$C_BOLD" "UNHEALTHY:" "$fail_count" "$C_RESET"
[[ "$warn_count" -gt 0 ]] && printf ' (%d warning(s))' "$warn_count"
printf '\n\n'

cat >&2 <<EOF
Troubleshooting:
  service status   ssh $SSH_HOST 'systemctl --user status $SERVICE_NAME'
  service logs     ssh $SSH_HOST 'journalctl --user -u $SERVICE_NAME -n 50 --no-pager'
  tunnel logs      ssh $SSH_HOST 'journalctl --user -u cloudflared -n 50 --no-pager'
  redeploy         ./deploy/deploy.sh
EOF

exit 1
