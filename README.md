# ClipFlow

Cross-device clipboard. Peer-to-peer. No cloud. End-to-end encrypted.

Copy something on your PC, paste it on your phone (and vice versa).
Send files, images, screenshots — all over your local WiFi, with
nothing routed through a server we operate.

![status](https://img.shields.io/badge/status-beta-amber)
![license](https://img.shields.io/badge/license-MIT-blue)
![platform](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-lightgrey)

## Why ClipFlow

- **No cloud, no account, no telemetry.** ClipFlow runs entirely on
  your machines. Pair once with a 6-digit code; from that point the
  two devices talk to each other directly over the LAN.
- **End-to-end encrypted.** Every clipboard frame is wrapped in
  AES-256-GCM keyed by an X25519 ECDH handshake. The session key
  never crosses the wire.
- **Works with any phone.** No app to install. Your phone scans a QR
  and Safari/Chrome loads a PWA the desktop binary serves itself.
  The PWA is installable to your home screen if you want.
- **Files too.** PDFs, images, videos, ZIPs, anything up to 200 MB.
  Files land in a controlled inbox; the user decides where to save.

## How it works

```
 ┌──────────────────┐                  ┌────────────────┐
 │ Desktop (Rust)   │   ws:// + ECDH   │ Phone (Safari) │
 │                  │  + AES-256-GCM   │                │
 │ • clipboard hook │ ◄──────────────► │ PWA bundle     │
 │ • SQLite history │                  │ • drag-drop    │
 │ • mDNS broadcast │                  │ • paste / send │
 │ • HTTP+WS server │                  │ • share-sheet  │
 └──────────────────┘                  └────────────────┘
```

1. The desktop binary opens a local HTTP+WebSocket server on a fixed
   port (47521 by default).
2. When you visit *Pair*, the server stamps a fresh 6-digit code, valid
   for 5 minutes, and renders a QR encoding `http://<ip>:<port>/...`.
3. Your phone scans the QR (or types the IP), the PWA loads from your
   own desktop's binary, and the WebSocket handshake completes with
   an X25519 ECDH and an HKDF-derived AES-256-GCM session key.
4. After the first success, the peer is stored in the desktop's local
   SQLite database. Every subsequent reconnect uses the same identity
   keypair and the same session key (cached client-side in IndexedDB),
   so reconnects are essentially instant.

See `src-tauri/src/server.rs`, `src-tauri/src/crypto.rs`, and
`src/lib/crypto.ts` for the full wire protocol.

## Install

### Pre-built binaries

Grab the latest release from the GitHub Releases page.

| Platform | Format | Notes |
|---|---|---|
| Windows 10 / 11 | `.msi` installer | Smart-screen warning until we ship signed builds — click "More info → Run anyway". |
| macOS 11+ | `.dmg` (Intel + Apple Silicon universal) | Right-click → Open the first time. |
| Linux | `.AppImage` | `chmod +x` and run. |

### Building from source

```bash
git clone <repo>
cd clipflow
npm install
npm run tauri build      # produces installers in src-tauri/target/release/bundle/
```

Requirements: Node ≥ 18, Rust ≥ 1.75 stable, platform-specific build
tools (Visual Studio Build Tools on Windows, Xcode on macOS, gcc +
webkit2gtk on Linux).

For day-to-day development:

```bash
npm run tauri dev        # hot-reload webview + auto-rebuild Rust on save
```

The PWA bundle in `dist/` is embedded into the Rust binary at compile
time via `rust-embed`, so a single build produces both the desktop
binary and the phone's PWA in one artifact.

## Pairing in 60 seconds

1. Launch ClipFlow on your desktop.
2. Open the **Pair** tab. You'll see a QR, a 6-digit code, and a
   small *Network status* panel — if the firewall row is amber/red,
   click **Add rule** once (UAC prompt) and it goes green.
3. On your phone, open the camera app and point it at the QR.
   Tap the banner that pops up — Safari loads the PWA.
4. The first connection takes 1–2 seconds (ECDH is computed once);
   every reconnect after that is sub-second.

If your phone can't scan QRs (or you want to test without one), open
Safari directly on `http://<your-pc-ip>:47521` and type the 6-digit
code shown on the desktop.

## Sending stuff

| Direction | How |
|---|---|
| Phone → Desktop, text | PWA's "Send to desktop" box |
| Phone → Desktop, image | 🖼️ button (re-encoded as compact JPEG/PNG before send) |
| Phone → Desktop, any file | 📎 button (PDF, video, ZIP, anything ≤ 200 MB) |
| Desktop → Phone, text | Copy in any app — the clipboard hook broadcasts |
| Desktop → Phone, image | Take a screenshot — same hook |
| Desktop → Phone, file | **Devices** tab → drag-and-drop / picker / paste |

Every sent frame waits for the desktop's encrypted `clip_ack` before
the phone shows "Sent ✓" — the toast can't lie about delivery.

## Architecture deep-dive

| Layer | Stack |
|---|---|
| Desktop GUI | Tauri 2 + React 18 (same React bundle as the PWA) |
| Transport | warp WebSockets, fixed port 47521 (`CLIPFLOW_PORT` env override) |
| Crypto (Rust) | `x25519-dalek`, `aes-gcm`, `hkdf`, `sha2` |
| Crypto (browser) | Web Crypto API where available, `@noble/curves` + `@noble/ciphers` fallback (iOS Safari on plain `http://` origins) |
| Persistence | `rusqlite` with bundled SQLite, IndexedDB on the PWA |
| Discovery | `mdns-sd` broadcast of `_clipflow._tcp.local.` |
| Clipboard | `arboard` (cross-platform read + write, including images via RGBA) |
| Notifications | `tauri-plugin-notification` |

The Rust binary serves the React bundle to phones over HTTP. The same
binary also hosts the WebSocket endpoint for the encrypted clipboard
stream. There is no other process and no other network listener.

## Privacy

ClipFlow does not collect, sell, or transmit any of your data. There
is no ClipFlow server. The pairing handshake, the clipboard stream,
and the file transfers all happen directly between your devices over
your local WiFi.

See [`PRIVACY.md`](./PRIVACY.md) for the full disclosure.

## License

MIT — see [`LICENSE`](./LICENSE).

## Status

Beta. Functional on Windows 11 + iPhone 13 mini (Safari 17) in
day-to-day use. macOS and Linux builds work but receive less testing.
Bug reports welcome.
