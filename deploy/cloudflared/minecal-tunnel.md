# Exposing MineCal as `https://calendar.example.com` with Cloudflare Tunnel

This is a runbook, not a script. Every command is copy-pasteable on `your-server`
unless marked **MANUAL STEP FOR THE HUMAN**, which means it needs a browser or
something only you can do.

## The short path

Once the one-time browser authorisation is done, everything below is automated:

```bash
./deploy/setup-tunnel.sh
```

That creates the tunnel, writes and validates `config.yml`, routes DNS, installs
and starts the user service, and then fetches the public URL to prove the whole
path works. It is idempotent, so re-running it is safe.

The script cannot do the authorisation itself — that needs a human in a browser —
and it says so clearly rather than failing obscurely. The manual steps are kept
below because they are worth understanding when something goes wrong.

---

The end state: `cloudflared` runs as a systemd **user** service, dials *out* to
Cloudflare, and Cloudflare forwards `https://calendar.example.com` to the MineCal
server on `http://127.0.0.1:8477`.

---

## Why this design: no open ports, no UFW change, no sudo

**No inbound port is required, and UFW is not touched.** This is the entire point
of using a tunnel rather than opening a port.

A tunnel connection is *outbound*: `cloudflared` opens long-lived TCP connections
to Cloudflare's edge on **port 7844** and keeps them open. Cloudflare then pushes
incoming requests for `calendar.example.com` down the connection that is already
established. From UFW's perspective the machine never accepts an inbound
connection on any port, so there is nothing to allow — the firewall state stays
exactly as it is (only 22 reachable from outside).

Concretely, this is why the alternative does not work here: a test listener on
`0.0.0.0:18787` was confirmed listening on `your-server` but was **unreachable** from
the Mac. It is not enough for the server to listen; UFW has to let the packet in,
and opening a port would need sudo. The tunnel bypasses the problem instead of
fighting it.

The server itself stays bound to `127.0.0.1` (`MINECAL_HOST` in `.env`), so even
from inside the LAN the API is not directly reachable. Only Cloudflare can reach
it, through the tunnel.

**No sudo is needed anywhere below.** Every step installs into `$HOME` or drives
`systemctl --user`. The one place sudo *would* normally appear — `cloudflared
service install`, which writes to `/etc/systemd/system` — is deliberately
replaced with a hand-written user unit (`deploy/systemd/cloudflared.service`).
The official Linux service instructions are at
<https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/do-more-with-tunnels/local-management/as-a-service/linux/>;
note their own warning that `cloudflared service install` needs elevated
privileges, which is exactly the constraint we are working around.

### The `Linger=no` caveat — read this

`your-server` has `Linger=no` (verified: `loginctl show-user maii -p Linger` →
`no`). Two real consequences:

1. A user service **does not survive logout**. If you log out of the desktop
   session, both `minecal-server` and `cloudflared` are stopped.
2. A user service **does not start at boot**; it starts when you log in.

`your-server` is a desktop that stays logged in, so in practice this is fine — but
it is a genuine limitation, not a detail to paper over. If the machine reboots
and nobody logs in, MineCal is offline.

**If you ever get sudo, this is the single command that fixes it:**

```bash
sudo loginctl enable-linger maii
```

Or, equivalently, as the user if polkit allows it:

```bash
loginctl enable-linger maii        # will prompt for auth if polkit requires it
```

After that, user services start at boot and keep running with nobody logged in.
Verify with `loginctl show-user maii -p Linger` → `Linger=yes`.

---

## 0. Prerequisites

The MineCal server must already be deployed and healthy:

```bash
./deploy/deploy.sh          # from the Mac
./deploy/verify-remote.sh --skip-tunnel
```

`cloudflared tunnel route dns` needs the zone to be on Cloudflare. It is:
`example.com` uses `sri.ns.cloudflare.com` and `lily.ns.cloudflare.com`.

---

## 1. Install `cloudflared` into `~/.local/bin` (no sudo)

The official downloads page is
<https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/downloads/>.
For Linux x86-64 it lists this direct binary URL, which is what the command below
uses:

```
https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64
```

That URL was verified from `your-server`: it resolves through GitHub's release
redirect to `release-assets.githubusercontent.com` and returns the binary. The
server is `x86_64` (`uname -m`), so `-amd64` is the right artefact.

Run on `your-server`:

```bash
mkdir -p ~/.local/bin

curl -fsSL -o ~/.local/bin/cloudflared \
  https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64

chmod +x ~/.local/bin/cloudflared
~/.local/bin/cloudflared --version
```

Expected output — verified on `your-server` while writing this:

```
cloudflared version 2026.11.2 (built 2026-11-23-13:03 UTC)
```

A nice sanity check: the binary is a statically linked x86-64 ELF, so it does not
depend on a system library version.

> **Note on PATH.** `~/.local/bin` is on your **login** shell PATH
> (`/home/user/.local/bin:...`) but **not** on the PATH systemd hands to a user
> service (`/usr/local/bin:/usr/bin` — verified via
> `systemctl --user show-environment`). That is exactly why the unit in
> `deploy/systemd/cloudflared.service` uses the absolute path
> `/home/user/.local/bin/cloudflared` rather than bare `cloudflared`. If you run
> commands over a non-interactive `ssh your-server '...'`, use the absolute path or
> `bash -lc`.

### The alternative, if you ever have sudo

`cloudflared` is in the Arch `extra` repository, so `sudo pacman -Syu cloudflared`
would install it to `/usr/bin`. That needs sudo and is therefore not the path
taken here. Mentioned only so the choice is explicit.

---

## 2. Authenticate — **MANUAL STEP FOR THE HUMAN**

```bash
cloudflared tunnel login
```

**This needs a human with a browser, and it is the one genuinely interactive step
in the whole deployment.** `cloudflared` cannot complete it alone:

1. It prints a URL and, if it cannot open a browser (which it cannot over SSH),
   waits for you to visit it.
2. On your Mac, open that URL, log in to Cloudflare, and select the **`example.com`**
   zone when prompted. (Pick `example.com`, not a different domain — the
   certificate is scoped to the zone you choose.)
3. Cloudflare then redirects back to a `localhost` URL on the machine running the
   command. Because you are on SSH, `cloudflared` prints that redirect URL and you
   may need to paste it back into the terminal.
4. On success it writes the **origin certificate** to `~/.cloudflared/cert.pem`.

Verify:

```bash
ls -l ~/.cloudflared/cert.pem
```

`cert.pem` is zone-scoped and reusable for every tunnel in `example.com`. Treat it
as a secret: it can create tunnels and DNS records for the whole zone.

```bash
chmod 600 ~/.cloudflared/cert.pem
```

---

## 3. Create the named tunnel

```bash
cloudflared tunnel create minecal
```

This prints and creates:

- a tunnel **UUID**, and
- a credentials file at `~/.cloudflared/<UUID>.json`.

Confirm it exists, and capture the UUID (you need it for `config.yml`):

```bash
cloudflared tunnel list
```

Set it as a shell variable for the next steps. The UUID is also the name of the
credentials file, so this reads it from there and avoids parsing CLI output:

```bash
TUNNEL_ID="$(basename "$(ls ~/.cloudflared/*.json | head -1)" .json)"
echo "$TUNNEL_ID"
```

(If you have created more than one tunnel, the glob is ambiguous — read the UUID
off `cloudflared tunnel list` and set `TUNNEL_ID` by hand.)

---

## 4. Write `~/.cloudflared/config.yml`

```bash
cat > ~/.cloudflared/config.yml <<EOF
# MineCal tunnel configuration.
#
# A locally-managed tunnel: cloudflared reads this file, dials out to Cloudflare,
# and forwards requests for calendar.example.com to the server on loopback.

tunnel: ${TUNNEL_ID}
credentials-file: /home/user/.cloudflared/${TUNNEL_ID}.json

ingress:
  # The only published application.
  - hostname: calendar.example.com
    service: http://127.0.0.1:8477

  # REQUIRED catch-all. Cloudflare's docs are explicit that a config file with
  # ingress rules must end with a catch-all rule; without it cloudflared refuses
  # to start. http_status:404 means any request that matches no hostname above
  # gets a 404 instead of being forwarded somewhere unintended.
  - service: http_status:404
EOF

chmod 600 ~/.cloudflared/config.yml
```

Then validate it — this catches typos and a missing catch-all:

```bash
cloudflared tunnel --config ~/.cloudflared/config.yml ingress validate
cloudflared tunnel --config ~/.cloudflared/config.yml ingress rule https://calendar.example.com
```

Expected — both commands were run against this exact config while writing this
runbook, and produced:

```
Validating rules from /home/user/.cloudflared/config.yml
OK

Using rules from /home/user/.cloudflared/config.yml
Matched rule #0
	hostname: calendar.example.com
	service: http://127.0.0.1:8477
```

Reference:
<https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/do-more-with-tunnels/local-management/configuration-file/>

Two details worth knowing:

- **The catch-all is mandated by the docs**, not optional politeness.
- Use `http://127.0.0.1:8477`, not `localhost:8477`. `localhost` can resolve to
  `::1` first, and the server binds `127.0.0.1` (IPv4) only, which would give an
  intermittent connection-refused. Being explicit sidesteps it.

---

## 5. Point DNS at the tunnel

```bash
cloudflared tunnel route dns minecal calendar.example.com
```

This creates a **proxied `CNAME`** for `calendar.example.com` →
`<UUID>.cfargotunnel.com`. It uses `cert.pem`, so step 2 must be done first.

> If a DNS record for `calendar.example.com` already exists, this command fails
> rather than replacing it. `cloudflared` has an explicit flag for that — after
> confirming you really want to repoint the hostname, run
> `cloudflared tunnel route dns --overwrite-dns minecal calendar.example.com`
> (verified present as `--overwrite-dns, -f` in `cloudflared tunnel route dns
> --help`). Without it, delete the old record in the dashboard and re-run, or pick
> a different hostname.

Verify from the Mac:

```bash
dig +short calendar.example.com
```

You should see Cloudflare IPs (the record is proxied, so it resolves to
Cloudflare's edge, not to your home IP — which is the point).

---

## 6. Run the tunnel as a systemd user service

The unit is version-controlled at `deploy/systemd/cloudflared.service` and is
installed automatically by `./deploy/deploy.sh` **once `config.yml` exists**. To
install it by hand:

```bash
mkdir -p ~/.config/systemd/user
install -Dm644 ~/Projects/minecal-server/deploy/systemd/cloudflared.service \
  ~/.config/systemd/user/cloudflared.service

systemctl --user daemon-reload
systemctl --user enable --now cloudflared
```

Check it:

```bash
systemctl --user status cloudflared
journalctl --user -u cloudflared -n 50 --no-pager
```

A healthy start logs the tunnel UUID, the edge addresses it connected to, and
`Registered tunnel connection`. Four connections is normal (one per Cloudflare
edge datacentre).

Why a hand-written user unit instead of `cloudflared service install`: the
official command writes to `/etc/systemd/system` and needs sudo. This unit does
the same job from `~/.config/systemd/user/`. Its `ExecStart` is:

```
/home/user/.local/bin/cloudflared tunnel --no-autoupdate --config /home/user/.cloudflared/config.yml run minecal
```

`--no-autoupdate` is deliberate: the binary was installed by hand, and an
auto-update would try to replace a file in a directory the service only needs
read access to. To upgrade on purpose, see the last section.

---

## 7. Verify end to end

From the Mac:

```bash
./deploy/verify-remote.sh                # includes the tunnel checks

curl -sS https://calendar.example.com/api/health
```

`/api/health` needs no token, so that second command should return
`{"ok":true,...}` from anywhere in the world. Authenticated endpoints still
require the bearer token:

```bash
curl -sS -H "Authorization: Bearer $MINECAL_TOKEN" \
  https://calendar.example.com/api/stats
```

Open `https://calendar.example.com/` in a browser and the app should load.

---

## Troubleshooting

**502 / 1033 from Cloudflare.** The tunnel is up but the origin is not. Check
`systemctl --user status minecal-server` and `curl -sS http://127.0.0.1:8477/api/health`
on `your-server`.

**Tunnel will not start: "no ingress rules" or "missing catch-all".** `config.yml`
must end with the `- service: http_status:404` rule. Run `ingress validate`.

**`cloudflared tunnel route dns` says the record already exists.** By design; use
`--overwrite-dns` after confirming you mean to repoint it (see step 5).

**Everything dies when you log out.** That is `Linger=no`; see the caveat at the
top. Get sudo and run `loginctl enable-linger maii`.

**Connection refused, but the server is definitely running.** Check the server is
on `127.0.0.1` and the ingress `service:` uses `127.0.0.1`, not `localhost`.

**Check the tunnel is actually connected, not merely running:**

```bash
ss -tn state established '( dport = :7844 )' | head
journalctl --user -u cloudflared -n 20 --no-pager | grep -i "registered tunnel connection"
```

---

## Upgrading cloudflared

Cloudflare supports releases within one year, so this is worth doing a few times a
year. Re-run the download and restart:

```bash
curl -fsSL -o ~/.local/bin/cloudflared \
  https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64
chmod +x ~/.local/bin/cloudflared
systemctl --user restart cloudflared
cloudflared --version
```

A tunnel restart drops in-flight requests for a moment. To avoid that, start a
second instance on the new version and stop the old one once it is connected
(Cloudflare calls these replicas); for a single-user calendar that is overkill.
