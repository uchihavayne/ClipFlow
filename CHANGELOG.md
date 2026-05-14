# Changelog

All notable changes are recorded here. Format loosely follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## 1.0.0-b24 — 2026-05-14

### Added
- 3 second connection-grace window so transient WS blips never surface
  as "Reconnecting" in the UI
- Smoother pulse animation, amber (not red) disconnected dot, subtle
  green glow on Connected
- Slide-in toast animation, debug breadcrumb hidden unless `?debug`
  query param is set
- Server `/version` endpoint + PWA self-update probe: a fresh MSI now
  causes the phone PWA to refresh automatically on next open
- Per-app `pop_pending_toasts` queue for clipboard-write failures and
  arrived-file notifications
- Native Windows notifications on every received clip (respects the
  `notify_on_sync` setting)
- Auto-start at login wiring through `tauri-plugin-autostart`
- Stats card on the History tab (clips today / total bytes / online
  peer count)
- 7-color accent picker in Settings, persisted across reloads
- History export to JSON via OS save dialog
- Drag-and-drop file send on the Devices tab (multi-file sequential)
- Full i18n strings for TR / EN / ES / DE / FR / IT / PT / JA
- Pair tab "Recent connection attempts" panel: shows live server-side
  observations of WS upgrade attempts (`upgrade-accepted`, `welcomed`,
  `rejected:...`) so the user can see whether the phone is even
  reaching the desktop
- CSP headers on the PWA static route (defends against LAN-XSS)
- Application-level ping/pong every 5 s + 12 s dead-threshold to kill
  suspended-Safari zombie WebSockets
- Visibility-resume `probeLiveness` round trip — Safari close/reopen
  recovers in <1.5 s without ever showing "Reconnecting"

### Changed
- Image send pipeline: PWA now downscales to 2048 px long edge and
  emits JPEG q=0.92 (5–10× smaller than previous PNG-everything path)
- Server inline ceiling raised 4 MB → 25 MB so re-encoded phone photos
  go through the inline path (and the history thumbnail renders)
- Generic files no longer auto-dump into Downloads — they're staged
  under `%LOCALAPPDATA%\com.aionextensions.clipflow\incoming\` and the
  user picks a destination via the OS save dialog
- "Save as…" on history rows now opens a real save dialog instead of
  silently writing to a fixed folder
- Reconnect backoff replaced with flat 300 ms — Safari-resume no
  longer queues up to 15 s of exponential backoff
- Fixed port 47521 (env `CLIPFLOW_PORT` override); QR URLs stay stable
  across desktop restarts

### Fixed
- Auto-paste failures now surface to the UI instead of disappearing
  into a `log::warn`
- `copy_file` Tauri command rejects symlinks (TOCTOU defense)
- PowerShell firewall queries wrapped in a 5 s timeout (UI never
  freezes on a slow domain controller)
- Pairing-code TTL race: `Utc::now()` is now captured once per
  handshake, monotonic decision regardless of mutex contention
- Bus broadcast capacity 64 → 1024 (no silent clip drops under rapid
  copy-paste)
- Ping nonce reset after pong; no 2^53 wrap risk
- Tauri webview's "Failed to fetch" false negative on the diagnostic
  HTTP probe (replaced with a Rust-side TCP probe)
- CMD console no longer flashes when the Pair tab is opened
  (CREATE_NO_WINDOW flag on PowerShell child processes)
- `index.html` served with `no-cache` headers; hashed `/assets/*`
  served with `max-age=31536000 immutable` — phone auto-refreshes
  bundle on each new desktop release
- Pairing reconnects without code (server accepts known peer by
  `peer_id` even after the original code expired)

## 1.0.0-b0 — initial pre-release

First end-to-end pipeline: pairing, encrypted transport, clipboard
broadcast, history persistence.
