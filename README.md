# MineCal

A multi-device, offline-first calendar and todo app with a deliberately plain
week view. Your data lives on your own server.

![The week view](docs/screenshots/week-light.png)

> ### This project is 100% vibe coded
>
> Every line — application code, tests, deployment scripts and this
> documentation — was written by an AI agent working from natural-language
> descriptions of what I wanted. I directed and reviewed; I did not hand-write
> it. It *is* genuinely tested (see [Tests](#tests) — 174 unit tests plus browser
> suites covering sync, offline behaviour and multi-device convergence), but
> read it in that spirit.

> ### The interface borrows heavily from [Tweek](https://tweek.so)
>
> Tweek is a commercial minimalist weekly planner, and its design is this app's
> reference: the absence of an hourly grid in favour of ruled paper, a tick that
> stays invisible until you hover a row, two colours per theme, and a "Someday"
> pool for undated work. MineCal is an **independent implementation with no
> affiliation to Tweek or its authors.** It also uses the open-source **Inter**
> typeface rather than Tweek's commercial *Suisse Intl*, which cannot be
> redistributed.

---

## What it is

- **Clients** — a native desktop app for macOS and Linux (Tauri 2), plus the same
  frontend installable as a phone PWA.
- **Server** — a small sync service: an append-only op log in SQLite, reached
  over HTTPS. It never holds a task model of its own.
- **Sync** — every edit is a small field-level write stamped with a hybrid
  logical clock. Concurrent edits merge per field rather than per record, so two
  devices editing the same task do not clobber each other.

### Three views

| Week | Month | Year |
|---|---|---|
| ![Week](docs/screenshots/week-light.png) | ![Month](docs/screenshots/month.png) | ![Year](docs/screenshots/year.png) |

A segmented control in the header switches between them; `M` cycles. Dark mode
follows the system, or can be pinned:

![Dark mode](docs/screenshots/week-dark.png)

Tasks carry notes, checklists, colours, times and repeat rules:

![Task card](docs/screenshots/task-card.png)

On a phone the same code runs as an installable PWA:

<img src="docs/screenshots/phone.png" width="320" alt="The app on a phone">

---

## Why it is built this way

Most calendar sync problems come from the server believing it owns the data.
MineCal inverts that: **the clients own the data, and the server is only a relay
that remembers writes in order.** Consequences worth knowing:

- The app is fully usable with no network. An edit is written locally first and
  queued; the UI never waits for a round trip.
- There is no server-side task table, so a client upgrade can never strand data
  or disagree with the server about what a task *is*.
- The merge rule is a deterministic total order over `(timestamp, deviceId)`, so
  every replica — including the server — reaches the same answer without
  coordinating. See `packages/shared/src/lww.ts`.

---

## Layout

```
minecal/
├── packages/
│   ├── shared/     Domain model, HLC, LWW merge, recurrence, the Replica
│   ├── server/     Fastify + SQLite sync relay
│   └── app/        React frontend; also the Tauri desktop shell
├── deploy/         systemd units, Cloudflare tunnel runbook, deploy script
└── scripts/        Workspace npm wrapper, verification tooling
```

All packages are one npm workspace, and Node 26 runs the TypeScript directly —
**there is no server build step.**

---

## Running it locally

```bash
./scripts/npmw.sh install

# Generate a token, then start the server and the app together.
export MINECAL_TOKEN="$(node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))")"
./scripts/npmw.sh run dev
```

- App (dev server): <http://localhost:5199>
- Sync server: <http://127.0.0.1:8477>

Open the app, then **Settings → Sync server**, paste the same token, and Save.

> **On `scripts/npmw.sh`** — it pins `npm_config_cache` and `CARGO_HOME` inside the
> repository. Some environments point those at a read-only or sandboxed home
> directory, which makes installs and Rust builds fail for reasons unrelated to
> the code. Prefer it over calling `npm` directly.

### Pairing a desktop build

The PWA needs no address: it is served *by* the sync server, so same-origin
applies. A native window has no such origin — a relative `/api/sync` resolves
against `tauri://localhost` and reaches nothing — so a desktop build wants an
absolute default. Give it one at build time:

```bash
# .env.local  (gitignored)
VITE_DEFAULT_ENDPOINT=https://calendar.example.com
```

Without it, the desktop app still works: type the address into Settings.

---

## Tests

**174 TypeScript tests, 28 Rust tests, 8 smoke checks, 6 visual scenarios,
102 browser end-to-end checks, 16 public-URL checks, 5 artifacts verified fresh.**

`./scripts/check-docs.sh` measures every one of those numbers and fails if this
file disagrees with reality, so they cannot quietly go stale.

```bash
./scripts/npmw.sh run test        # sync core, server, client sync loop
./scripts/npmw.sh run typecheck   # every workspace
```

The sync core is the part that must not regress, so it carries most of the tests:
concurrent edits to different fields, concurrent edits to the *same* field, clock
skew, delete-versus-edit races, idempotent replay, and order-independence
(applying the same ops in any order yields identical state).

### Browser suites

These drive the real app in a real browser against a real server. They exist
because unit tests cannot tell you whether the thing works.

```bash
./scripts/e2e-deployed.mjs      # sync pipeline: 19 checks
./scripts/e2e-interactions.mjs  # what a person does: 32 checks
./scripts/e2e-recurrence.mjs    # repeating-task rules: 21 checks
./scripts/e2e-live-sync.mjs     # live propagation: 11 checks
./scripts/e2e-recovery.mjs      # resync and generation reset: 9 checks
./scripts/e2e-offline.mjs       # works with no network: 10 checks
```

They need a running server (see `deploy/`), reached through an SSH forward. Each
covers something specific:

- **sync** — create → replicate to a second browser context → survive a reload →
  edit while offline → reconnect → concurrent edits converge.
- **interactions** — drag between days, edit a title, notes, time, colour,
  checklist progress, the repeat preset, Someday, search, the keyboard shortcuts,
  switching between week/month/year, and the chrome rules.
- **recurrence** — a series expands exactly 7 days apart; ticking one occurrence
  leaves the others alone; dragging moves only that day; "skip this day" removes
  one; a biweekly rule alternates week by week.
- **live sync** — a change on one device appears on the other in **under 0.2s
  with the other device never touched.** This is the property a user actually
  notices, and the one a client that only syncs on user action would silently fail.
- **recovery** — forced resync, a generation bump, and a server log reset each
  bring data *back* rather than losing it.
- **offline** — the app opens with the network genuinely cut, edits made offline
  survive a reload, and they reach the server on reconnect.

> A note on testing offline: Playwright's `context.setOffline(true)` blocks
> requests **before** they reach a service worker, so it cannot test this at all —
> it once reported a failure that did not exist. The suite uses CDP network
> emulation and asserts the network is genuinely cut first.

### Visual verification

```bash
./scripts/npmw.sh run build -w @minecal/app
PLAYWRIGHT_BROWSERS_PATH="$PWD/.playwright" node scripts/visual-check.mjs
node scripts/analyze-shots.mjs
```

`visual-check.mjs` renders the real build against a stub server and asserts on
live DOM geometry — column widths, gaps, row heights, radii, computed styles.
`analyze-shots.mjs` then decodes the PNGs to confirm what only pixels can prove:
that the theme painted, that the accent and task colours rendered, and that the
ruled lines drew.

`scripts/make-screenshots.mjs` regenerates the images in this README, always from
invented data against a stub server, so no real task can end up in them.

### Checking the artifacts

```bash
./scripts/verify-artifacts.sh   # every built artifact embeds the current UI
./scripts/check-pwa.mjs         # 28 installability checks
./scripts/check-docs.sh         # the numbers in this file are true
./scripts/smoke.sh              # the real server entry point end to end
```

Tauri embeds the web build into the app binary at compile time, so an artifact can
silently lag the source. `verify-artifacts.sh` checks five locations with two
gates: the content-hashed JS/CSS filenames (stored uncompressed, so a missing one
is proof), and a timestamp comparison that catches icon-only changes.

---

## Building the desktop apps

```bash
# macOS — produces MineCal.app, then packages it into a .dmg
./scripts/make-dmg.sh

# Linux — build ON a Linux machine, where webkit2gtk is present
CARGO_HOME="$PWD/.cargo-home" \
  ./scripts/npmw.sh run tauri build -w @minecal/app -- --bundles deb appimage
```

> `make-dmg.sh` exists because `tauri build --bundles dmg` drives `hdiutil create`,
> which needs to attach a block device and is refused in a sandboxed environment.
> The script uses `hdiutil makehybrid` instead. The result mounts and works; it
> just lacks the custom volume background.

Details, including the macOS notification caveat, are in
[`docs/DESKTOP.md`](docs/DESKTOP.md).

---

## Deploying the server

See [`deploy/README.md`](deploy/README.md). In short:

```bash
./deploy/deploy.sh          # sync, install, build, restart, health-check
```

The server binds `127.0.0.1` and is exposed through a Cloudflare tunnel, so **no
inbound port is opened and no firewall rule changes.** The one manual step is a
browser authorisation for the tunnel; `deploy/setup-tunnel.sh` does everything
else. Hostnames and paths in `deploy/` are placeholders — substitute your own.

---

## Keyboard

| Keys | Action |
|---|---|
| `←` / `→` | Previous / next period (a week, month or year, matching the view) |
| `T` | Jump to today |
| `M` | Cycle the view: week → month → year |
| `N` | New task for today |
| `Ctrl` / `⌘` + `F` | Search |
| `Enter` | Add the next task while composing |
| `Esc` | Close a card or panel |

Typing a time into a new task is recognised inline: `9:30 Standup` creates a
09:30 task titled "Standup". Deadlines are deliberately *not* matched —
`Submit report by 18:00` keeps its title — along with bare numbers, durations and
dates. The full rule set is in `packages/shared/src/smart-date.ts`.

---

## Design notes

The visual language follows the reference weekly planner named above: no hourly
grid, ruled lines rather than borders, a tick that stays invisible until you hover
a row, and two colours per theme. The tokens transcribed from that reference — row
heights, radii, the exact palette, motion durations — are in
`packages/app/src/design/tokens.ts` and `packages/app/src/styles/global.css`.

Deliberate departures:

- **Seven equal columns.** The reference merges the weekend into one column for a
  six-column week; this uses a conventional seven and switches to horizontal
  scrolling on narrow screens rather than crushing each day to ~26px.
- **Three views.** The reference is week-first; this adds month and year.
- **Inter** instead of the reference's commercial typeface.
- **Native notifications** on macOS and Linux, fired by a scheduler in the desktop
  shell. The app must be running (it stays in the tray) — there is no background
  daemon, so a fully quit app will not notify.

### How the styling is done

CSS custom properties in `styles/global.css` define every colour, metric and
radius, and components apply them through inline `style` objects. The theme can
therefore be swapped at runtime — including a user-chosen accent and background —
by rewriting a handful of properties on `<html>`, with no re-render.

Tailwind was part of the original stack and was **removed**: measured, it added
11,225 bytes to the stylesheet (3.71 kB → 14.93 kB, 75% of the CSS) while not a
single utility class was used anywhere — 116 inline style objects and zero
Tailwind classes. What it contributed was a preflight reset that `global.css`
already performs itself.

---

## License

[MIT](LICENSE).
