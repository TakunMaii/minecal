# Desktop builds

The desktop app is a Tauri 2 shell around the same React frontend used by the web
and phone builds. Tauri adds what a browser cannot provide: a real window, a tray
icon that keeps the app resident, and native OS notifications.

```
packages/app/
├── src/            the shared frontend
└── src-tauri/      the Rust shell (this document)
    ├── src/        main.rs, lib.rs, scheduler.rs
    ├── icons/      app and tray icons
    └── capabilities/  Tauri permission declarations
```

---

## Why Tauri

The deciding constraint was **one codebase for desktop and phone**. Tauri renders
the frontend in the platform's own webview, so the identical build runs as a
macOS app, a Linux app, and an installable PWA. The alternatives were assessed
and rejected:

- **egui / Iced / Slint** are Rust-native and would need a second, separate UI for
  the phone — and their web targets render to a canvas, which cannot be installed
  as a PWA or read by a screen reader.
- **GPUI** (Zed's toolkit) compiles Metal shaders at build time and therefore
  requires a full Xcode install; this machine has only the Command Line Tools, so
  it fails outright.
- **GTK4** is excellent on Linux but needs the entire GTK stack bundled by hand on
  macOS, producing an app that matches nothing else on the system.

Tauri needs only the Command Line Tools on macOS and the standard webkit2gtk
packages on Linux; both were verified present.

---

## Prerequisites

**macOS** — Command Line Tools are sufficient (a full Xcode install is *not*
required, contrary to what some Tauri documentation implies for iOS targets):

```bash
xcode-select --install
```

**Linux** — verified present on the target machine: `webkit2gtk-4.1`,
`gtk3`, `librsvg`, `libappindicator-gtk3`, `base-devel`, `pkgconf`.

```bash
# Arch
sudo pacman -S --needed webkit2gtk-4.1 gtk3 librsvg libappindicator-gtk3 base-devel
```

---

## Building

```bash
# From the repository root.
./scripts/npmw.sh install

# macOS: produces MineCal.app and MineCal.dmg under src-tauri/target/release/bundle/
CARGO_HOME="$PWD/.cargo-home" ./scripts/npmw.sh run tauri build -w @minecal/app

# Linux: run this ON the Linux machine, not cross-compiled.
CARGO_HOME="$PWD/.cargo-home" ./scripts/npmw.sh run tauri build -w @minecal/app
```

`CARGO_HOME` is set explicitly because the default `~/.cargo` may be unwritable in
a sandboxed environment. Pointing it inside the repository keeps builds
self-contained and reproducible.

### Development

```bash
./scripts/npmw.sh run tauri dev -w @minecal/app
```

This starts the Vite dev server on port 5199 and opens the shell against it.

---

## Notifications

A scheduler inside the Rust shell fires native notifications for timed tasks.

**How the data reaches it.** The frontend derives the reminder set from the
replica and pushes the *entire* set whenever anything changes
(`packages/app/src/data/notifications.ts`). The shell replaces its queue
wholesale. This is deliberate: reminders are a projection of the tasks, so
recomputing them is idempotent and there is no incremental diffing to get wrong.
Each reminder's `id` is stable (`<taskId>` or `<taskId>:<occurrenceDate>`), so
replacing the queue cannot re-fire something already delivered.

**Reminder time.** 10 minutes before a task's time, configurable via
`LEAD_MINUTES`. Times are computed on the user's *local wall clock*, including
across daylight-saving changes.

**Policy decisions, stated plainly:**

- Reminders already in the past when scheduled are **skipped**, not fired. A
  backlog of notifications on app start would be worse than missing them.
- A reminder fires **once**. The shell records what it has fired in memory, so
  restarting the app re-arms today's remaining reminders — reasonable, and much
  simpler than persisting a fire log.
- **The app must be running.** Closing the window hides it to the tray rather
  than quitting, so notifications keep working. Fully quitting the app stops
  them; there is no launchd or systemd daemon. This is a deliberate scope
  boundary, not an oversight.

### macOS: signing and permissions

macOS requires an application bundle to be signed before it will deliver
notifications, and the user must grant permission on first use.

- This project signs **ad-hoc**, because no Apple Developer ID certificate is
  installed here. That is enough for notifications to work locally, but the app
  is not notarised, so:
  - On first launch, macOS may refuse to open it. Use **right-click → Open**, or
    `xattr -dr com.apple.quarantine /Applications/MineCal.app`.
  - The app cannot be distributed to other people without a real Developer ID.
- If notification permission is denied, it must be re-enabled in
  **System Settings → Notifications → MineCal**. The app surfaces the failure
  rather than silently doing nothing.

### Linux

Notifications go through the XDG desktop notification specification, which works
under KDE, GNOME, XFCE and most others. A notification daemon must be running
(`dunst` is present on the target machine).

---

## Tray behaviour

| Action | Result |
|---|---|
| Close the window | Hides to the tray; notifications keep working |
| Left-click the tray icon | Toggles the window |
| Tray → Quit | Exits the process |

The "hide instead of quit" behaviour is what makes reminders useful, so it is
implemented in `on_window_event` with an explicit `quitting` flag — without that
flag a Quit from the tray would be swallowed by the same handler.

---

## Known limitations

- **No global hotkey on Wayland.** The underlying library supports X11 only;
  Wayland has no agreed protocol for it yet. On X11 it works.
- **Linux rendering differs slightly from macOS.** Tauri uses WebKitGTK on Linux
  and WKWebView on macOS, so font metrics differ a little. The app sticks to a CSS
  subset both handle identically, and `scripts/visual-check.mjs` verifies the
  layout in a real browser engine.
- **No auto-update.** Building the app again is the update path.
