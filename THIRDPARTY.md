# Third-Party Notices — ClipFlow

ClipFlow is built on a stack of MIT/Apache-2.0-licensed open-source
libraries. This document lists everything in the runtime bundle and
the build pipeline that's authored by someone other than the AION
Extensions team.

## Rust runtime (`src-tauri/Cargo.toml`)

| Crate | Version | License | Purpose |
|---|---|---|---|
| `tauri` | 2.x | MIT/Apache-2.0 | Webview shell + IPC |
| `tauri-plugin-clipboard-manager` | 2.x | MIT/Apache-2.0 | Cross-platform clipboard read/write |
| `tauri-plugin-notification` | 2.x | MIT/Apache-2.0 | Native notifications |
| `tauri-plugin-os` | 2.x | MIT/Apache-2.0 | OS info exposed to frontend |
| `tauri-plugin-autostart` | 2.x | MIT/Apache-2.0 | Start-with-login wiring |
| `tauri-plugin-dialog` | 2.x | MIT/Apache-2.0 | Native save / open dialogs |
| `tokio` | 1.x | MIT | Async runtime |
| `warp` | 0.3 | MIT | HTTP + WebSocket server |
| `futures-util` | 0.3 | MIT/Apache-2.0 | Stream combinators |
| `rust-embed` | 8.x | MIT | PWA bundle baked into binary |
| `mdns-sd` | 0.11 | Apache-2.0 | Bonjour service broadcast |
| `local-ip-address` | 0.6 | MIT/Apache-2.0 | LAN IP detection |
| `arboard` | 3.4 | MIT/Apache-2.0 | Native clipboard image support |
| `x25519-dalek` | 2.0 | BSD-3-Clause | ECDH key agreement |
| `aes-gcm` | 0.10 | MIT/Apache-2.0 | Authenticated encryption |
| `sha2` / `hkdf` | 0.10 / 0.12 | MIT/Apache-2.0 | Hash + key derivation |
| `rand` | 0.8 | MIT/Apache-2.0 | CSPRNG |
| `base64` | 0.22 | MIT/Apache-2.0 | Wire encoding |
| `rusqlite` | 0.32 (bundled) | MIT | Local history database |
| `serde` / `serde_json` | 1.x | MIT/Apache-2.0 | Serialization |
| `uuid` | 1.x | MIT/Apache-2.0 | Peer + frame IDs |
| `image` | 0.25 | MIT/Apache-2.0 | Image decode for clipboard image set |
| `dirs` | 5.x | MIT/Apache-2.0 | Per-OS user dir resolution |
| `mime_guess` | 2.x | MIT/Apache-2.0 | File-type → MIME mapping |
| `opener` | 0.7 | MIT/Apache-2.0 | "Open with OS handler" |
| `log` / `env_logger` | 0.4 / 0.11 | MIT/Apache-2.0 | Logging |
| `anyhow` / `thiserror` | 1.x | MIT/Apache-2.0 | Error handling |
| `chrono` | 0.4 | MIT/Apache-2.0 | Time / dates |

## Browser / PWA runtime (`package.json`)

| Package | Version | License | Purpose |
|---|---|---|---|
| `react` / `react-dom` | 18.x | MIT | UI |
| `@tauri-apps/api` | 2.x | MIT/Apache-2.0 | IPC bridge |
| `@tauri-apps/plugin-clipboard-manager` | 2.x | MIT/Apache-2.0 | Clipboard plugin (desktop) |
| `@tauri-apps/plugin-notification` | 2.x | MIT/Apache-2.0 | Notification plugin |
| `@tauri-apps/plugin-os` | 2.x | MIT/Apache-2.0 | OS plugin |
| `@tauri-apps/plugin-dialog` | 2.x | MIT/Apache-2.0 | Dialog plugin |
| `@noble/curves` | latest | MIT | Pure-JS X25519 fallback |
| `@noble/ciphers` | latest | MIT | Pure-JS AES-GCM fallback |
| `@noble/hashes` | latest | MIT | Pure-JS HKDF / SHA-256 |
| `qrcode` | latest | MIT | QR rendering in the Pair tab |
| `vite` | 5.x | MIT | Build tool |
| `vite-plugin-pwa` | 0.21 | MIT | PWA manifest + service worker |
| `@vitejs/plugin-react` | latest | MIT | React Fast Refresh |
| `typescript` | 5.x | Apache-2.0 | Type checking |

## Fonts / Icons

- **Inter** (Google Fonts, OFL-1.1) — loaded from Google Fonts CDN
  for the desktop UI. The PWA falls back to system-ui when offline.
- **JetBrains Mono** (Google Fonts, OFL-1.1) — monospace for the
  pairing code display.

## Specifications referenced

The wire protocol is built against:

- IETF **RFC 6455** — The WebSocket Protocol
- IETF **RFC 7748** — Curve25519 (X25519)
- IETF **RFC 5869** — HKDF
- NIST **SP 800-38D** — GCM mode
- **mDNS** (RFC 6762) / **DNS-SD** (RFC 6763) — peer discovery

## Acknowledgements

- The Tauri team for an MV3-grade WebView2 wrapper that doesn't
  pretend to be Electron.
- Paul Miller (`@noble`) for the audited pure-JS crypto primitives
  that make ClipFlow work on iOS Safari over plain `http://`.
- The `arboard` maintainers — cross-platform native clipboard with
  image support is harder than it looks.

## License

ClipFlow itself is MIT-licensed. See `LICENSE`.
