# MineCal deployment

Operator's guide for running MineCal on `your-server` (`your-server.example.com`).

Everything here works **without sudo**. Where a step would genuinely need it, that
is called out explicitly and marked as a manual step for the human.

## What runs where

| Piece | Where | How |
| --- | --- | --- |
| Sync server (Fastify + SQLite) | `your-server`, `/home/user/Projects/minecal-server` | systemd **user** unit `minecal-server` |
| Web client | built into `packages/app/dist`, served by the server | same origin, no CORS |
| Public HTTPS access | `https://calendar.example.com` | `cloudflared` **user** unit, outbound tunnel |
| Database | `~/.local/share/minecal/minecal.db` | SQLite in WAL mode |

The server binds `127.0.0.1:8477`. It is never directly reachable from the
network — only Cloudflare, through the tunnel.

## Configuration

The server reads every setting from environment variables, and also from a `.env`
file in its working directory (`/home/user/Projects/minecal-server/.env`). Real
environment variables win over the file, so a one-off override needs no edit.

`deploy.sh` generates `.env` on first run with a fresh token and never overwrites
an existing one — regenerating it would de-authorise every paired client.

| Variable | Default | Notes |
| --- | --- | --- |
| `MINECAL_TOKEN` | *(required)* | At least 16 characters. The server refuses to start without it. |
| `MINECAL_HOST` | `127.0.0.1` | Loopback by default; the tunnel dials it from the same machine. |
| `MINECAL_PORT` | `8477` | |
| `MINECAL_DB` | `~/.local/share/minecal/minecal.db` | |
| `MINECAL_STATIC_DIR` | *(unset)* | The built frontend. Without it the server serves the API only. |
| `MINECAL_ENV_FILE` | `./.env` | Override the `.env` location, e.g. to run two instances. |
| `MINECAL_POLL_TIMEOUT` | `25` | Seconds a long-poll may be held. |
| `MINECAL_MAX_OPS` | `500` | Ops returned in one sync response. |
| `MINECAL_COMPACT_AFTER` | `5000` | Log size that triggers compaction. |
| `MINECAL_TRUST_PROXY` | `true` | Correct behind the tunnel. |
| `MINECAL_LOG_LEVEL` | `info` | |

## The one constraint that shapes everything

`your-server` has `Linger=no`, and `sudo` requires a password that is not available
non-interactively. So:

- Services are **user** units (`~/.config/systemd/user/`), which need no
  privileges at all.
- Services **stop when the user logs out** and **start at login, not at boot**.
  `your-server` is a desktop that stays logged in, so this is fine in practice — but
  it is a real limitation. If the box reboots and nobody logs in, MineCal is down.
- Nothing opens a firewall port. UFW keeps allowing only port 22 from outside;
  the tunnel is entirely outbound on port 7844. See
  [cloudflared/minecal-tunnel.md](cloudflared/minecal-tunnel.md).

If sudo ever becomes available, one command removes the login caveat:

```bash
sudo loginctl enable-linger maii
```

---

## First-time setup, in order

`<mac>` = run on the Mac, `<server>` = run on `your-server`.
(`ssh your-server '...'` from the Mac works for every `<server>` command.)

1. **`<server>`** Check the base is there (all of this was verified when the
   deploy was written):

   ```bash
   node -v            # expect v26.13.1
   command -v node    # expect /usr/bin/node
   command -v npm
   ```

2. **`<mac>`** Deploy. This uploads the tree, installs dependencies, builds the
   frontend, generates `.env` with a fresh token if absent, installs the systemd
   unit, restarts the service, and waits for `/api/health`:

   ```bash
   ./deploy/deploy.sh
   ```

3. **`<mac>`** Confirm the server side is healthy (tunnel not yet configured, so
   skip those checks):

   ```bash
   ./deploy/verify-remote.sh --skip-tunnel
   ```

4. **`<server>`, human + browser** Set up the tunnel. This is the only
   interactive step in the whole process — `cloudflared tunnel login` needs a
   human to authorise it in a browser:

   ```bash
   cloudflared tunnel login
   ```

   Full details, including the DNS route and the tunnel's systemd unit:
   [cloudflared/minecal-tunnel.md](cloudflared/minecal-tunnel.md).

5. **`<server>`** Install and start the tunnel unit (the runbook covers this;
   `deploy.sh` also installs it automatically once `config.yml` exists):

   ```bash
   systemctl --user enable --now cloudflared
   ```

6. **`<mac>`** Full verification, tunnel included:

   ```bash
   ./deploy/verify-remote.sh
   curl -sS https://calendar.example.com/api/health
   ```

Then pair each client with the token from step 2 (see
[Rotating the token](#rotating-the-token) for where it lives).

### After a first `deploy.sh`, the service is enabled

`deploy.sh` runs `systemctl --user enable --now minecal-server`, so it comes back
at the next login without further action. It does *not* come back at boot — see
the `Linger` note above.

---

## Deploying a change

```bash
./deploy/deploy.sh              # full: frontend rebuild + service restart
./deploy/deploy.sh --no-build   # server-only change; keeps the existing dist
./deploy/deploy.sh --dry-run    # report what would be uploaded, change nothing
```

`deploy.sh` is idempotent and safe to re-run. Specifically:

- It never regenerates `MINECAL_TOKEN` if `.env` already has one. This matters:
  the token is the only credential every paired client holds, and regenerating it
  would 401 every device until each is re-paired.
- It transfers the tree as a tar over SSH (no rsync on the server) and swaps
  staging into place only after the upload fully succeeds, so a dropped
  connection does not leave a half-written checkout.
- It keeps the last 3 previous trees under
  `~/Projects/.minecal-deploy-backups/` on the server. The project is not a git
  repository, so this is the only "what did it look like before" record there is.
  To roll back, copy a backup over the live tree and restart:

  ```bash
  ls -1dt ~/Projects/.minecal-deploy-backups/*/ | head
  cp -a ~/Projects/.minecal-deploy-backups/<stamp>/. ~/Projects/minecal-server/
  systemctl --user restart minecal-server
  ```

  (Copy the backup *contents*; do not replace the directory, or you lose
  `node_modules` and `.env`.)

---

## Reading the logs

```bash
ssh your-server 'journalctl --user -u minecal-server -f'     # follow
ssh your-server 'journalctl --user -u minecal-server -n 100 --no-pager'
ssh your-server 'journalctl --user -u minecal-server --since "1 hour ago"'
```

The tunnel has its own unit:

```bash
ssh your-server 'journalctl --user -u cloudflared -f'
```

Convenience aliases on the server:

```bash
systemctl --user status minecal-server
systemctl --user restart minecal-server
systemctl --user stop minecal-server
```

Note that a healthy long-poll request (`/api/wait`) can legitimately be open for
`MINECAL_POLL_TIMEOUT` seconds (25 by default). A restart waits up to 40s for
those to drain before the service stops, so a restart is not always instant.

### If the service will not start

A crash loop exhausts the start limit and leaves the unit `failed`, after which a
plain `restart` does nothing. Clear it first:

```bash
systemctl --user reset-failed minecal-server
systemctl --user restart minecal-server
```

The usual cause is a bad `.env` — most often a token shorter than the 16-character
minimum, which the server rejects at startup with a clear message in the journal:

```bash
journalctl --user -u minecal-server -n 30 --no-pager
```

`deploy.sh` already runs `reset-failed` before restarting, so re-running the
deploy is usually the fastest fix.

---

## Checking sync health

`/api/health` is unauthenticated (it is what the deploy script and uptime checks
poll). Everything else needs the bearer token.

```bash
curl -sS http://127.0.0.1:8477/api/health          # on the server
curl -sS https://calendar.example.com/api/health      # from anywhere
```

`/api/stats` is the one to watch for sync health — it needs the token:

```bash
ssh your-server
TOKEN="$(sed -n 's/^MINECAL_TOKEN=//p' ~/Projects/minecal-server/.env)"
curl -sS -H "Authorization: Bearer $TOKEN" http://127.0.0.1:8477/api/stats
```

What the numbers mean:

| Field | Meaning | What to look for |
| --- | --- | --- |
| `ops` | total operations in the log | Grows as you edit. Flat while you are actively using a client is suspicious. |
| `lastSeq` | sequence of the newest op | Should advance when any device syncs. |
| `minAckedSeq` | oldest sequence every device has acknowledged | **The key health signal.** If this lags far behind `lastSeq`, some device has stopped syncing — that is your problem device. |
| `generation` | increments on compaction | Should rarely change. |
| `devices` | number of paired devices | Should match what you expect. |

The gap `lastSeq - minAckedSeq` is unreclaimed history. It is normal for it to
grow while a device is offline, and it is what `MINECAL_COMPACT_AFTER` eventually
reclaims. A permanently stuck `minAckedSeq` means one device is not syncing.

Also useful:

```bash
curl -sS -H "Authorization: Bearer $TOKEN" http://127.0.0.1:8477/api/devices
```

If a device looks stuck, the cheapest fix is usually to open the app on it and let
it complete one sync round.

---

## Rotating the token

The token lives in `~/Projects/minecal-server/.env` on the server (mode 600) and
is injected by systemd via `EnvironmentFile=`. Rotating **de-authorises every
client**, so expect to re-pair each one.

```bash
ssh your-server
cd ~/Projects/minecal-server

cp .env ".env.bak.$(date +%Y%m%d-%H%M%S)"        # so you can undo
NEW="$(openssl rand -hex 32)"
sed -i "s/^MINECAL_TOKEN=.*/MINECAL_TOKEN=$NEW/" .env
systemctl --user restart minecal-server

sed -n 's/^MINECAL_TOKEN=//p' .env                # the new token; pair clients with this
```

Then, to undo, copy the backup back and restart.

A few notes:

- **Do not** edit `.env` and forget to restart — systemd reads it at start, so the
  old token stays live until the service restarts.
- Generate with `openssl rand -hex 32`. Hex avoids any quoting question in a
  `KEY=value` file that systemd parses.
- The token is a bearer token: anyone who has it has full access. Treat it like a
  password, and rotate it if it ever lands in a log, a screenshot or a chat.
- After rotating, old clients will fail with HTTP 401 until re-paired. That is
  the intended effect, not a bug.

---

## Backing up the database

**Use `sqlite3 .backup`, never `cp`.** The database runs in **WAL mode**
(`PRAGMA journal_mode = WAL` is set by the server's store). In WAL mode a
committed transaction can live entirely in the `-wal` sidecar file and not yet be
in the main `.db` file.

So a plain `cp minecal.db backup.db` can produce a backup that is missing recent
commits. Worse, it can capture a torn state: the copy is taken while the server
may be mid-write, and `.db` plus `.db-wal` plus `.db-shm` are three files that
must agree. Copying only the `.db` — the intuitive thing to do — silently drops
everything still in the WAL.

`sqlite3 .backup` uses SQLite's own online backup API, which is safe against a
running server and produces a single consistent file:

```bash
ssh your-server
mkdir -p ~/backups/minecal

sqlite3 ~/.local/share/minecal/minecal.db \
  ".backup '$HOME/backups/minecal/minecal-$(date +%Y%m%d-%H%M%S).db'"

ls -lh ~/backups/minecal/
```

To restore, stop the service first so nothing is writing:

```bash
systemctl --user stop minecal-server

# Keep the current database around in case the restore is the mistake.
mv ~/.local/share/minecal/minecal.db ~/.local/share/minecal/minecal.db.before-restore
# Remove stale sidecars; they belong to the database being replaced.
rm -f ~/.local/share/minecal/minecal.db-wal ~/.local/share/minecal/minecal.db-shm

cp ~/backups/minecal/minecal-<stamp>.db ~/.local/share/minecal/minecal.db

systemctl --user start minecal-server
curl -sS http://127.0.0.1:8477/api/health
```

Deleting the `-wal`/`-shm` files matters: they belong to the database you just
replaced, and leaving them next to a different file can corrupt the restore.

Integrity check, if you want to be sure a backup is sound:

```bash
sqlite3 ~/backups/minecal/minecal-<stamp>.db "PRAGMA integrity_check;"
```

### Pulling a backup to the Mac

There is no `rsync` on the server, but `scp` works:

```bash
scp your-server:~/backups/minecal/minecal-<stamp>.db ~/Downloads/
```

Only copy files produced by `.backup` this way. Do not `scp` the live
`minecal.db` — same WAL problem.

---

## Verifying the deployment

```bash
./deploy/verify-remote.sh                 # everything, including the tunnel
./deploy/verify-remote.sh --skip-tunnel   # server only
./deploy/verify-remote.sh --host other    # a different ssh alias
```

It checks, in one SSH round trip: node present, the user systemd instance,
the unit installed/enabled/active, the port listening **on loopback only**,
`/api/health`, whether the web client is actually served, that the token is
present and long enough, that the frontend is built, and that the tunnel is
installed, configured, running and connected. It exits non-zero on any failure
and prints a troubleshooting block.

---

## Reference: files and paths

**In this repo**

| Path | What |
| --- | --- |
| `deploy/deploy.sh` | idempotent deploy, run from the Mac |
| `deploy/verify-remote.sh` | health assertions over SSH |
| `deploy/systemd/minecal-server.service` | server user unit |
| `deploy/systemd/cloudflared.service` | tunnel user unit |
| `deploy/cloudflared/minecal-tunnel.md` | tunnel runbook (has the one interactive step) |

**On the server**

| Path | What |
| --- | --- |
| `~/Projects/minecal-server/` | deployed tree |
| `~/Projects/minecal-server/.env` | token and config, mode 600 |
| `~/Projects/.minecal-deploy-backups/` | last 3 previous trees |
| `~/.config/systemd/user/minecal-server.service` | installed unit |
| `~/.config/systemd/user/cloudflared.service` | installed tunnel unit |
| `~/.local/share/minecal/minecal.db` | the database (+ `-wal`, `-shm`) |
| `~/.cloudflared/cert.pem` | Cloudflare origin certificate (secret) |
| `~/.cloudflared/config.yml` | tunnel ingress config |
| `~/.local/bin/cloudflared` | the tunnel binary |

**Uninstalling the services** (without sudo):

```bash
systemctl --user disable --now cloudflared minecal-server
rm ~/.config/systemd/user/cloudflared.service ~/.config/systemd/user/minecal-server.service
systemctl --user daemon-reload
```

This leaves the database, the deploy tree and the tunnel credentials in place.

## Configuration

All server configuration is environment variables in `.env`, read by systemd via
`EnvironmentFile=`. The server does **not** read `.env` itself — `loadEnvFile()`
exists in `packages/server/src/config.ts` but is never called, so the systemd
`EnvironmentFile=` line is what actually supplies these values. (That is worth
knowing before debugging "why is my `.env` ignored" when running the server by
hand outside systemd.)

| Variable | Default | Notes |
| --- | --- | --- |
| `MINECAL_HOST` | `127.0.0.1` | Keep on loopback; the tunnel dials it locally. |
| `MINECAL_PORT` | `8477` | |
| `MINECAL_DB` | `~/.local/share/minecal/minecal.db` | Parent directory is created automatically. |
| `MINECAL_TOKEN` | none (**required**) | Min 16 chars; the server refuses to start without it. |
| `MINECAL_STATIC_DIR` | unset | Path to the built frontend. If unset or missing, the server serves **API only** and `/` returns 404. |
| `MINECAL_POLL_TIMEOUT` | `25` | Seconds a client may long-poll `/api/wait`. Must stay below `TimeoutStopSec=40` in the unit. |
| `MINECAL_MAX_OPS` | `500` | Max ops returned per sync. |
| `MINECAL_COMPACT_AFTER` | `5000` | Ops retained before compaction. |
| `MINECAL_TRUST_PROXY` | `true` | Correct behind the Cloudflare tunnel. |
| `MINECAL_LOG_LEVEL` | `info` | Set `debug` temporarily when investigating a sync problem. |
