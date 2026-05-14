# ClipFlow Privacy Policy

**Effective: May 2026**

The short version: ClipFlow has no backend, no cloud, no account. Your clipboard data never leaves your local WiFi network.

## What ClipFlow does NOT do

- ❌ No cloud uploads, ever
- ❌ No accounts, sign-ups, or "free trials"
- ❌ No analytics, telemetry, "anonymous metrics", crash reporting
- ❌ No advertising
- ❌ No third-party SDKs
- ❌ No remote API calls of any kind

## How it works

ClipFlow's desktop app runs a tiny HTTP+WebSocket server on **your local network only** (e.g. `192.168.x.x` or `10.x.x.x`). The phone connects directly to that server using a URL like `ws://<your-desktop-ip>:<port>/ws`. There is no relay server. There is no cloud.

When you copy something on one device, it's:

1. Captured by the local clipboard hook
2. Encrypted with **AES-256-GCM** using a key derived from **X25519 ECDH** with the paired peer's public key
3. Sent over the WebSocket to the paired peer
4. Decrypted on the other device
5. Optionally written to that device's OS clipboard

The encryption keys are generated **on the device** during the first pairing and never transmitted in cleartext. The pairing QR code contains the desktop's **public** X25519 key (safe to share — like an SSH public key) and a one-time **6-digit pairing code** valid for 5 minutes.

## Data that stays on your device

| Data | Location |
|---|---|
| Clipboard history (last N items, configurable) | SQLite file in your user profile (`%APPDATA%/com.aionextensions.clipflow/` on Windows, `~/Library/Application Support/com.aionextensions.clipflow/` on macOS, `~/.local/share/com.aionextensions.clipflow/` on Linux) |
| Paired peer list (peer ID, nickname, public key) | Same SQLite file |
| Settings | Same SQLite file |
| Your X25519 private key | Same data dir, `identity.key`, file permissions 0600 on Unix |

## Permissions ClipFlow requests

| Permission | Why |
|---|---|
| **Clipboard read/write** | The whole point — read what you copy, write what peers send. |
| **Local network** | Bind a TCP port + accept WebSocket connections from paired devices on your WiFi. |
| **Auto-start** (optional) | Launch ClipFlow when you log in, if you enable it in Settings. |
| **Notifications** (optional) | Let you know when a clip syncs from another device. |

ClipFlow does NOT request:
- ❌ Network access to the internet (the app makes zero outbound requests; the only network traffic is inbound from your other devices on the same WiFi)
- ❌ Access to your files (other than its own data directory)
- ❌ Camera, microphone, location, contacts
- ❌ Background services beyond the tray app you opened

## Open source

ClipFlow's source is MIT-licensed and published. Read it, audit it, build it from source.

## Contact

Questions? Email **uchihavayne@gmail.com** or open an issue on the repository.
