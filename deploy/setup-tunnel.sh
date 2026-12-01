#!/usr/bin/env bash
#
# Bring up the Cloudflare tunnel for MineCal.
#
# Run this from the Mac, AFTER the one-time browser authorisation. Everything
# else — creating the tunnel, writing the config, pointing DNS at it, installing
# and starting the user service, and proving the whole path works end to end — is
# automated here, because those steps are mechanical and easy to get subtly wrong
# by hand.
#
# The authorisation itself cannot be automated: `cloudflared tunnel login` needs a
# human to approve it in a browser. This script detects whether that has happened
# and tells you exactly what to do if not, rather than failing obscurely.
#
# Idempotent: safe to re-run. An existing tunnel is reused, an existing config is
# preserved unless --force is given, and an existing DNS route is left alone.
#
# Usage:  ./deploy/setup-tunnel.sh [--hostname calendar.example.com] [--force]

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SSH_HOST="${MINECAL_SSH_HOST:-your-server}"
TUNNEL_NAME="minecal"
HOSTNAME="${MINECAL_HOSTNAME:-calendar.example.com}"
LOCAL_UPSTREAM="http://127.0.0.1:8477"
FORCE=0

while [ $# -gt 0 ]; do
  case "$1" in
    --hostname) HOSTNAME="${2:?--hostname needs a value}"; shift 2 ;;
    --force) FORCE=1; shift ;;
    -h|--help) sed -n '2,20p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) printf 'unknown argument: %s\n' "$1" >&2; exit 2 ;;
  esac
done

info() { printf '  %s\n' "$1"; }
ok()   { printf '\033[32m ok \033[0m %s\n' "$1"; }
warn() { printf '\033[33mwarn\033[0m %s\n' "$1"; }
die()  { printf '\033[31merror:\033[0m %s\n' "$1" >&2; exit 1; }
step() { printf '\n==> %s\n' "$1"; }

# Every remote command runs non-interactively, so a broken key fails fast rather
# than hanging on a password prompt.
remote() { ssh -o BatchMode=yes -o ConnectTimeout=15 "$SSH_HOST" "$@"; }

command -v ssh >/dev/null 2>&1 || die "ssh not found"

step "Preflight"
remote true 2>/dev/null || die "cannot ssh to '$SSH_HOST' non-interactively"
ok "ssh $SSH_HOST reachable"

remote 'test -x ~/.local/bin/cloudflared' \
  || die "cloudflared is not installed on $SSH_HOST at ~/.local/bin/cloudflared.
     Install it without sudo with:
       ssh $SSH_HOST 'curl -fsSL -o ~/.local/bin/cloudflared https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64 && chmod +x ~/.local/bin/cloudflared'"
ok "cloudflared present ($(remote '~/.local/bin/cloudflared --version 2>/dev/null' | head -1))"

# Resolve the remote home directory once.
#
# This is not the same as the local `$HOME`, and mixing them up is an easy
# mistake: an earlier revision built the credentials path from `$HOME`, which on
# this Mac is `/home/user`, then asked the *server* to `test -f` it. The server
# reported "missing" for a file that was sitting right there, and the setup aborted
# after the tunnel had already been created.
remote_home="$(remote 'printf %s "$HOME"')"
[ -n "$remote_home" ] || die "could not determine the home directory on $SSH_HOST"
info "remote home: $remote_home"

# The server must be up, or the tunnel would be pointed at nothing.
if remote 'curl -fsS -o /dev/null http://127.0.0.1:8477/api/health'; then
  ok "the MineCal server is answering on 127.0.0.1:8477"
else
  die "the MineCal server is not answering on $SSH_HOST:8477.
     Run ./deploy/deploy.sh first."
fi

# ---------------------------------------------------------------------------
step "Checking the Cloudflare authorisation"
# ---------------------------------------------------------------------------
# `cloudflared tunnel login` writes cert.pem. Without it nothing else can work,
# and the failure mode is a confusing permissions error, so it is checked here
# with a clear message.
if ! remote 'test -f ~/.cloudflared/cert.pem'; then
  warn "no ~/.cloudflared/cert.pem — the one-time browser authorisation has not been done."
  printf '\n'
  printf '  This is the only step that needs you. On the machine you are reading this:\n\n'
  printf '      ssh %s\n' "$SSH_HOST"
  printf '      ~/.local/bin/cloudflared tunnel login\n\n'
  printf '  It prints a URL. Open it in any browser you like — the callback is hosted by\n'
  printf '  Cloudflare, not localhost, so your own machine works fine. Approve the zone,\n'
  printf '  then re-run this script.\n\n'
  exit 1
fi
ok "cert.pem present (authorised)"

# ---------------------------------------------------------------------------
step "Creating the tunnel"
# ---------------------------------------------------------------------------
# Reuse an existing tunnel of the same name so re-running does not accumulate
# duplicates.
existing_id="$(remote "~/.local/bin/cloudflared tunnel list --output json 2>/dev/null" \
  | python3 -c "
import json,sys
try:
    tunnels = json.load(sys.stdin)
except Exception:
    sys.exit(0)
for t in tunnels:
    if t.get('name') == '$TUNNEL_NAME':
        print(t.get('id',''))
        break
" 2>/dev/null || true)"

if [ -n "$existing_id" ]; then
  ok "tunnel '$TUNNEL_NAME' already exists ($existing_id)"
  TUNNEL_ID="$existing_id"
else
  info "creating tunnel '$TUNNEL_NAME'"
  remote "~/.local/bin/cloudflared tunnel create $TUNNEL_NAME" >/dev/null \
    || die "could not create the tunnel"
  TUNNEL_ID="$(remote "~/.local/bin/cloudflared tunnel list --output json" \
    | python3 -c "
import json,sys
for t in json.load(sys.stdin):
    if t.get('name') == '$TUNNEL_NAME':
        print(t.get('id','')); break
")"
  [ -n "$TUNNEL_ID" ] || die "the tunnel was created but could not be found in the list"
  ok "created tunnel $TUNNEL_ID"
fi

credentials="$remote_home/.cloudflared/$TUNNEL_ID.json"
remote "test -f $credentials" || die "expected credentials at $credentials but they are missing"

# ---------------------------------------------------------------------------
step "Writing the tunnel configuration"
# ---------------------------------------------------------------------------
# The heredoc is deliberately unquoted, so `$TUNNEL_ID` and `$remote_home` expand
# into the config here. The file is then written to the remote through a pipe,
# which is why nothing in it is re-parsed as shell on the other side.
read -r -d '' CONFIG <<EOF || true
# MineCal tunnel. Generated by deploy/setup-tunnel.sh.
#
# The server binds loopback only, so the tunnel is the single way in. No inbound
# port is opened and UFW is untouched.
tunnel: $TUNNEL_ID
credentials-file: $remote_home/.cloudflared/$TUNNEL_ID.json

ingress:
  - hostname: $HOSTNAME
    service: $LOCAL_UPSTREAM
  # Required catch-all. Without it cloudflared refuses to start.
  - service: http_status:404
EOF

if remote 'test -f ~/.cloudflared/config.yml' && [ "$FORCE" -eq 0 ]; then
  ok "~/.cloudflared/config.yml already exists (use --force to overwrite)"
else
  printf '%s\n' "$CONFIG" | remote 'mkdir -p ~/.cloudflared && cat > ~/.cloudflared/config.yml'
  remote 'chmod 600 ~/.cloudflared/config.yml'
  ok "wrote ~/.cloudflared/config.yml"
fi

# Validate before relying on it, using cloudflared's own parser.
if remote '~/.local/bin/cloudflared tunnel --config ~/.cloudflared/config.yml ingress validate' >/dev/null 2>&1; then
  ok "the ingress configuration validates"
else
  remote '~/.local/bin/cloudflared tunnel --config ~/.cloudflared/config.yml ingress validate' || true
  die "the ingress configuration did not validate"
fi

# ---------------------------------------------------------------------------
step "Pointing DNS at the tunnel"
# ---------------------------------------------------------------------------
# `route dns` is idempotent for an existing record, so this is safe to re-run.
if remote "~/.local/bin/cloudflared tunnel route dns $TUNNEL_NAME $HOSTNAME" 2>&1 | tee /tmp/minecal-route.log | grep -qiE "already|updated|added|created"; then
  ok "DNS route for $HOSTNAME is in place"
else
  # A failure here is often just "the record already exists", which is fine.
  if grep -qiE "already exists|record with that host already exists" /tmp/minecal-route.log; then
    ok "DNS route for $HOSTNAME already existed"
  else
    warn "could not confirm the DNS route; output was:"
    sed 's/^/      /' /tmp/minecal-route.log >&2
    die "DNS routing failed"
  fi
fi

# ---------------------------------------------------------------------------
step "Starting the tunnel service"
# ---------------------------------------------------------------------------
remote 'mkdir -p ~/.config/systemd/user'
# Install from the repo's unit, which is already verified by systemd-analyze.
scp -q "$REPO_ROOT/deploy/systemd/cloudflared.service" "$SSH_HOST:~/.config/systemd/user/cloudflared.service" \
  || die "could not copy the systemd unit"
remote 'systemctl --user daemon-reload'
remote 'systemctl --user enable --now cloudflared' >/dev/null 2>&1 || true
sleep 4

if remote 'systemctl --user is-active cloudflared' | grep -q '^active$'; then
  ok "cloudflared.service is active"
else
  remote 'systemctl --user status cloudflared --no-pager -n 20' >&2 || true
  die "cloudflared.service did not start"
fi

# ---------------------------------------------------------------------------
step "Verifying the public URL"
# ---------------------------------------------------------------------------
# The real test: fetch the public hostname from here, over the internet, and
# confirm it is MineCal and not a Cloudflare error page.
printf '  waiting for %s to answer' "$HOSTNAME"
public_ok=0
for _ in $(seq 1 30); do
  code="$(curl -s -o /tmp/minecal-public.html -w '%{http_code}' --max-time 10 "https://$HOSTNAME/api/health" 2>/dev/null || echo 000)"
  if [ "$code" = "200" ] && grep -q '"service":"minecal"' /tmp/minecal-public.html 2>/dev/null; then
    public_ok=1
    break
  fi
  printf '.'
  sleep 2
done
printf '\n'

if [ "$public_ok" -eq 1 ]; then
  ok "https://$HOSTNAME serves MineCal over the internet"
  info "$(cat /tmp/minecal-public.html)"
  rm -f /tmp/minecal-public.html /tmp/minecal-route.log
  printf '\n\033[32mTunnel is up.\033[0m Open https://%s on your phone and add it to the home screen.\n' "$HOSTNAME"
  printf 'Pair it with the token from:\n'
  printf '  ssh %s '"'"'sed -n "s/^MINECAL_TOKEN=//p" ~/Projects/minecal-server/.env'"'"'\n' "$SSH_HOST"
else
  warn "https://$HOSTNAME did not return MineCal (last HTTP code: ${code:-none})"
  printf '\n  DNS can take a minute to propagate. Re-check with:\n'
  printf '    curl -s https://%s/api/health\n' "$HOSTNAME"
  printf '  Tunnel logs:\n'
  printf '    ssh %s '"'"'journalctl --user -u cloudflared -n 50 --no-pager'"'"'\n' "$SSH_HOST"
  exit 1
fi
