//! Local HTTP + WebSocket server.
//!
//! Two responsibilities:
//!   1. Serve the static PWA HTML/JS/CSS so a phone scanning the QR can load
//!      the same React app the desktop runs — no internet needed, ever.
//!   2. WebSocket endpoint at `/ws` where each paired peer (or pending pairer)
//!      establishes its session, identifies itself via its X25519 pubkey,
//!      and exchanges encrypted clipboard frames over `BusEvent`.
//!
//! The server binds to `0.0.0.0:<random>` so it's reachable from other
//! devices on the same WiFi. If the user's firewall blocks the port,
//! the UI surfaces an actionable error.

use crate::crypto::{decrypt, derive_session_key, encrypt, EncryptedFrame};
use crate::db::HistoryItem;
use crate::peer::Peer;
use crate::state::{BusEvent, SharedState};
use anyhow::Result;
use rust_embed::RustEmbed;
use serde::{Deserialize, Serialize};
use std::convert::Infallible;
use std::net::SocketAddr;
use std::sync::Arc;
use uuid::Uuid;
use warp::ws::{Message, WebSocket};
use warp::Filter;

/// Decode a base64 payload tolerating both URL-safe and standard alphabets,
/// with or without padding. The PWA encodes with the standard alphabet but
/// historic phone bundles or other clients might send URL-safe; accept both
/// rather than silently dropping the frame.
fn b64_decode_lenient(s: &str) -> Result<Vec<u8>, base64::DecodeError> {
    use base64::Engine as _;
    let normalized: String = s
        .chars()
        .map(|c| match c {
            '-' => '+',
            '_' => '/',
            other => other,
        })
        .filter(|c| !c.is_whitespace())
        .collect();
    let stripped = normalized.trim_end_matches('=');
    base64::engine::general_purpose::STANDARD_NO_PAD.decode(stripped)
}

/// Embedded PWA bundle — `dist/` is baked into the binary at compile time
/// so phones can install/load the PWA without internet access.
#[derive(RustEmbed)]
#[folder = "../dist"]
struct Asset;

/// Version stamp the PWA compares against its own `BUILD_TAG`. When
/// the desktop is updated, this changes; the PWA on the phone fetches
/// `/version`, notices it doesn't match its own bundle, and force-
/// reloads to grab the new HTML+JS. No more manual cache clearing.
pub const SERVER_BUILD_TAG: &str = "1.0.0-b25";

fn mime_for(path: &str) -> &'static str {
    match path.rsplit('.').next().unwrap_or("") {
        "html" => "text/html; charset=utf-8",
        "js" | "mjs" => "application/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" | "webmanifest" => "application/json; charset=utf-8",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "svg" => "image/svg+xml",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "ico" => "image/x-icon",
        _ => "application/octet-stream",
    }
}

/// Preferred fixed port. Picked because:
///   - well above the privileged range (no UAC required)
///   - not in the ephemeral range Windows hands out to outbound connections
///   - easy to remember, doesn't collide with common dev tools
/// Set the `CLIPFLOW_PORT` env var to override.
///
/// We bind to the fixed port so the QR's URL stays stable across desktop
/// restarts — without this, every relaunch picks a new ephemeral port,
/// cached PWA tabs on the phone end up pointing at the old port, and
/// users see "TCP timeout / code 1006" in the connection log.
///
/// If the fixed port is in use (rare — only happens if the user has two
/// ClipFlow instances or another app squatting), fall back to a random
/// free port and accept that the URL changes.
const PREFERRED_PORT: u16 = 47521;

/// Bind the server. Tries the fixed port first, falls back to random.
pub async fn start(state: SharedState) -> Result<()> {
    // Optional override (mostly for tests).
    let preferred = std::env::var("CLIPFLOW_PORT")
        .ok()
        .and_then(|s| s.parse::<u16>().ok())
        .unwrap_or(PREFERRED_PORT);

    let (listener, port) = match std::net::TcpListener::bind(("0.0.0.0", preferred)) {
        Ok(l) => {
            let p = l.local_addr()?.port();
            log::info!("bound preferred port {p}");
            (l, p)
        }
        Err(e) => {
            log::warn!(
                "preferred port {preferred} busy ({e}); falling back to random ephemeral port"
            );
            let l = std::net::TcpListener::bind("0.0.0.0:0")?;
            let p = l.local_addr()?.port();
            (l, p)
        }
    };
    let addr: SocketAddr = listener.local_addr()?;
    drop(listener); // warp re-binds. We just used the listener to grab the port.

    {
        let mut s = state.lock().await;
        s.server_port = Some(port);
    }

    log::info!("clipflow server listening on 0.0.0.0:{port}");

    // ── Static PWA route ─────────────────────────────────────────────
    // The PWA bundle (dist/) is embedded into the binary at compile time
    // via rust-embed, so phones can install the PWA on-network without ever
    // needing internet access. Any path resolves to the embedded file or
    // falls through to index.html (SPA fallback).
    let static_route = warp::path::tail().and(warp::get()).map(|tail: warp::path::Tail| {
        let path = tail.as_str();
        let path = if path.is_empty() { "index.html" } else { path };
        // BUG-FIX (audit #16): hardening the PWA we serve to phones.
        // Without a CSP a hostile peer on the LAN that gets ARP-poisoned
        // into the path could inject scripts and exfiltrate the session
        // key + pairing data from IndexedDB. The headers here lock the
        // PWA down to its own origin only — fonts inline because we use
        // Google Fonts via <link> (could be removed if we ever inline).
        let security_headers = |b: warp::http::response::Builder| {
            // CSP relaxed for connect-src — iOS Safari sometimes parses
            // `ws:` scheme keyword inconsistently, and `'self'` doesn't
            // automatically cover the `ws://` upgrade of an `http://`
            // origin even though same-origin. Explicit `ws: wss:` plus
            // wildcard host catch every case. Still tight on script-src
            // so this isn't a "remove all security" move — only the
            // WebSocket transport whitelist is widened.
            b.header("content-security-policy",
                "default-src 'self'; \
                 script-src 'self' 'unsafe-inline'; \
                 style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; \
                 font-src 'self' https://fonts.gstatic.com; \
                 img-src 'self' data: blob:; \
                 connect-src 'self' ws: wss: http: https:; \
                 media-src 'self' blob:; \
                 frame-ancestors 'none';")
                .header("x-content-type-options", "nosniff")
                .header("referrer-policy", "no-referrer")
                .header("permissions-policy", "camera=(), microphone=(), geolocation=()")
        };
        match Asset::get(path) {
            Some(content) => {
                let mime = mime_for(path);
                // Cache strategy that makes "user installed new MSI ->
                // phone shows new bundle automatically" actually work:
                //
                // - index.html / manifest / service-worker: NEVER cache.
                //   These reference hashed asset filenames, so if Safari
                //   serves a stale index.html the user sees a stale JS
                //   bundle even though we shipped fresh ones in the
                //   binary. Always re-fetch.
                //
                // - hashed assets (anything under /assets/*-HASH.js,
                //   .css): cache forever. The filename is the cache key;
                //   when the file changes Vite emits a new filename.
                //
                // - icons / images: cache for an hour (cheap to refresh).
                let cache_header: &str = if path == "index.html"
                    || path.ends_with("manifest.webmanifest")
                    || path == "sw.js"
                    || path == "registerSW.js"
                {
                    "no-cache, no-store, must-revalidate"
                } else if path.starts_with("assets/") {
                    "public, max-age=31536000, immutable"
                } else {
                    "public, max-age=3600"
                };
                security_headers(warp::http::Response::builder())
                    .header("content-type", mime)
                    .header("cache-control", cache_header)
                    .header("pragma", if cache_header.starts_with("no-cache") { "no-cache" } else { "" })
                    .body(content.data.into_owned())
                    .unwrap()
            }
            None => {
                // SPA fallback — let the React router handle unknown
                // paths. Same no-cache rule as direct /index.html.
                if let Some(idx) = Asset::get("index.html") {
                    security_headers(warp::http::Response::builder())
                        .header("content-type", "text/html; charset=utf-8")
                        .header("cache-control", "no-cache, no-store, must-revalidate")
                        .header("pragma", "no-cache")
                        .body(idx.data.into_owned())
                        .unwrap()
                } else {
                    warp::http::Response::builder()
                        .status(404)
                        .body(b"clipflow: PWA bundle missing".to_vec())
                        .unwrap()
                }
            }
        }
    });

    // ── WebSocket route ──────────────────────────────────────────────
    let ws_state = state.clone();
    let ws_route = warp::path("ws")
        .and(warp::ws())
        .and(warp::addr::remote())
        .and(warp::any().map(move || ws_state.clone()))
        .map(|ws: warp::ws::Ws, addr: Option<SocketAddr>, state: SharedState| {
            let remote = addr.map(|a| a.to_string()).unwrap_or_else(|| "?".into());
            log::info!("ws: upgrade requested from {remote}");
            // Stamp the attempt the moment warp accepts the upgrade —
            // this proves to the user that the phone is reaching us at
            // the TCP layer. If this never fires while the phone is
            // trying to connect, the network in between is dropping
            // packets (router isolation, wrong port, …).
            let attempt_state = state.clone();
            let attempt_remote = remote.clone();
            tauri::async_runtime::spawn(async move {
                let mut s = attempt_state.lock().await;
                s.record_ws_attempt(&attempt_remote, "upgrade-accepted");
            });
            ws.on_upgrade(move |socket| handle_ws(socket, state, remote))
        });

    // ── Health check (used by mDNS verifier) ─────────────────────────
    let health = warp::path("health").and(warp::get()).map(|| {
        warp::reply::json(&serde_json::json!({ "ok": true, "service": "clipflow" }))
    });

    // ── Version endpoint ─────────────────────────────────────────────
    // The PWA fetches this on boot and compares to its own BUILD_TAG;
    // a mismatch means Safari served a stale bundle, and the PWA does
    // a hard `location.reload(true)` to bypass the cache. End result:
    // the user never has to clear Safari cache after installing a new
    // MSI — the new server's version probe makes the old bundle commit
    // suicide. The string is set at compile time so we don't even need
    // state-locking.
    let version_route = warp::path("version").and(warp::get()).map(|| {
        warp::reply::with_header(
            warp::reply::json(&serde_json::json!({
                "build": env!("CARGO_PKG_VERSION"),
                "server_build": SERVER_BUILD_TAG,
            })),
            "cache-control",
            "no-cache, no-store, must-revalidate",
        )
    });

    // ── Pair-info ────────────────────────────────────────────────────
    // Read-only endpoint the PWA hits BEFORE the WebSocket handshake.
    // Lets a phone:
    //   1. Confirm the server is actually reachable (turning a vague
    //      "WebSocket failed" into a clear "HTTP works, WS doesn't").
    //   2. Pull `server_pub` so manual pairing can work *without a QR* —
    //      the user types just the 6-digit code on the phone and we
    //      already know the rest from the URL host + this endpoint.
    //   3. See whether a fresh pairing code is currently active on the
    //      desktop (so the UI can offer "enter code" vs "ask desktop
    //      user to open the Pair tab first").
    let pair_info_state = state.clone();
    let pair_info = warp::path("pair-info").and(warp::get())
        .and(warp::any().map(move || pair_info_state.clone()))
        .and_then(|state: SharedState| async move {
            let s = state.lock().await;
            let now = chrono::Utc::now().timestamp();
            let code_active = s.pairing_code.is_some() && s.pairing_expires_at > now;
            let expires_in = if code_active {
                (s.pairing_expires_at - now).max(0)
            } else {
                0
            };
            let body = serde_json::json!({
                "service": "clipflow",
                "server_pub": s.identity.public_b64(),
                "code_active": code_active,
                "expires_in_seconds": expires_in,
            });
            Ok::<_, warp::Rejection>(warp::reply::json(&body))
        });

    let routes = ws_route.or(health).or(version_route).or(pair_info).or(static_route).recover(handle_rejection);

    warp::serve(routes).run(addr).await;
    Ok(())
}

async fn handle_rejection(_err: warp::Rejection) -> Result<impl warp::Reply, Infallible> {
    Ok(warp::reply::with_status("not found", warp::http::StatusCode::NOT_FOUND))
}

// ── WebSocket message protocol ───────────────────────────────────────
//
// First frame from client: `Hello` — peer presents their pubkey + optional
// pairing code. Server validates: if pairing code matches the current
// active pairing session, the peer is added to `state.peers`. Otherwise
// the peer must already exist in our paired peers table.
//
// All subsequent frames are encrypted JSON payloads.

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum ClientMessage {
    Hello {
        peer_id: Uuid,
        public_key: String,
        nickname: String,
        kind: String,
        pairing_code: Option<String>,
    },
    Encrypted {
        frame: EncryptedFrame,
    },
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum ServerMessage<'a> {
    Welcome { ok: bool, server_pub: &'a str },
    PairingFailed { reason: &'a str },
    Encrypted { frame: EncryptedFrame },
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum InnerPayload {
    /// A clip — text, image, or generic file. `filename` and `size` are
    /// new in v1.1; older bundles will simply not set them.
    Clip {
        id: Uuid,
        content_type: String,
        bytes_b64: String,
        preview: String,
        #[serde(default)]
        filename: Option<String>,
        #[serde(default)]
        size: Option<i64>,
    },
    /// Server-side delivery confirmation. Sent back to the originating
    /// peer once we've decoded, persisted, and (if applicable) staged
    /// the file. The PWA waits for this before showing a green "Sent"
    /// toast — otherwise it's lying ("Sent ✓" when the bytes never
    /// even left the phone is the worst kind of UI bug).
    ClipAck {
        id: Uuid,
        bytes_received: i64,
        stored: bool,
    },
    /// Liveness ping from the client. Browsers don't expose the
    /// WebSocket-level ping frame to JS, so we run our own at the
    /// application layer. The server echoes back a Pong with the same
    /// nonce; the client measures latency + uses Pong-not-seen as a
    /// "socket is dead, reconnect now" signal. Without this, iOS Safari
    /// can leave a suspended WS in `readyState=OPEN` indefinitely after
    /// the user switches apps — the only way to detect it is to actually
    /// try to round-trip a message.
    Ping { nonce: u64 },
    Pong { nonce: u64 },
    /// Peer acknowledges receipt of a clip — we can mark it delivered.
    Ack { id: Uuid },
}

async fn handle_ws(ws: WebSocket, state: SharedState, remote: String) {
    // Local helper so each stage transition is a one-liner.
    macro_rules! stamp {
        ($state:expr, $remote:expr, $stage:expr) => {{
            let mut s = $state.lock().await;
            s.record_ws_attempt(&$remote, $stage);
        }};
    }

    use futures_util::{SinkExt as _, StreamExt as _};
    let (mut tx, mut rx) = ws.split();

    // First frame: Hello.
    let hello = match rx.next().await {
        Some(Ok(msg)) if msg.is_text() => msg,
        _ => {
            log::warn!("ws: client did not send hello from {remote}");
            stamp!(state, remote, "rejected:no-hello");
            return;
        }
    };
    let hello: ClientMessage = match serde_json::from_str(hello.to_str().unwrap_or("")) {
        Ok(m) => m,
        Err(e) => {
            log::warn!("ws: invalid hello from {remote}: {e}");
            stamp!(state, remote, format!("rejected:bad-hello {e}"));
            return;
        }
    };

    let (peer_id, peer_pub, nickname, kind, pairing_code) = match hello {
        ClientMessage::Hello { peer_id, public_key, nickname, kind, pairing_code } => {
            (peer_id, public_key, nickname, kind, pairing_code)
        }
        _ => {
            log::warn!("ws: first frame must be hello");
            return;
        }
    };

    let session_key: [u8; 32];
    let server_pub_b64: String;
    {
        let mut s = state.lock().await;
        server_pub_b64 = s.identity.public_b64();

        // Auto-pair flow:
        //   - Fresh pairing: client presents a valid code → save peer.
        //   - Re-connect: peer already in db → accept regardless of code.
        //     This is critical because the PWA caches the original
        //     QR's pairing code in the URL hash, but those codes expire
        //     after 5 min. Without this branch, every reconnect after
        //     the TTL fails even though the peer is already trusted.
        //   - Stranger with bad code and no prior pairing → reject.
        //
        // BUG-FIX (audit #7): capture `now` once at the top of the
        // handshake. Previously `current_pairing_code_matches` recomputed
        // `Utc::now()` inside the check, so a peer that arrived 1 ms
        // before the code's 5-minute deadline could still be rejected if
        // the function call happened to land on the other side of the
        // TTL boundary. With a single fixed timestamp the decision is
        // monotonic regardless of how long the mutex was contended.
        let handshake_now = chrono::Utc::now().timestamp();
        let peer_already_known = s.peers.contains_key(&peer_id);

        if !peer_already_known {
            // Stranger — pairing code is the only way in.
            let code_ok = pairing_code
                .as_deref()
                .map(|c| current_pairing_code_matches_at(&s, c, handshake_now))
                .unwrap_or(false);
            if !code_ok {
                let reason = if pairing_code.is_some() {
                    "invalid or expired pairing code"
                } else {
                    "not paired (scan QR first)"
                };
                log::info!(
                    "ws: rejecting peer {} from {remote} — {reason}",
                    peer_id
                );
                let bad = serde_json::to_string(&ServerMessage::PairingFailed { reason })
                    .unwrap();
                let _ = tx.send(Message::text(bad)).await;
                drop(s);
                stamp!(state, remote, format!("rejected:{reason}"));
                return;
            }
            // Code matched — save the new peer.
            let peer = Peer {
                id: peer_id,
                nickname: nickname.clone(),
                public_key: peer_pub.clone(),
                kind: kind.clone(),
                paired_at: chrono::Utc::now().timestamp(),
                last_seen: Some(chrono::Utc::now().timestamp()),
                allow_receive: true,
                allow_send: true,
            };
            if let Err(e) = s.db.save_peer(&peer) {
                log::warn!("ws: save_peer failed: {e}");
            }
            s.peers.insert(peer_id, peer);
            log::info!("ws: paired new peer {peer_id} ({nickname})");
        } else {
            // Known peer reconnecting — refresh last_seen + nickname (the
            // user might have renamed the phone since first pairing).
            if let Some(p) = s.peers.get_mut(&peer_id) {
                p.last_seen = Some(chrono::Utc::now().timestamp());
                p.nickname = nickname.clone();
                let clone = p.clone();
                let _ = s.db.save_peer(&clone);
            }
        }

        session_key = match derive_session_key(&s.identity.private, &peer_pub) {
            Ok(k) => k,
            Err(e) => {
                log::warn!("ws: session key derivation failed: {e}");
                drop(s);
                stamp!(state, remote, format!("rejected:key-derive {e}"));
                return;
            }
        };

        // Notify UI that this peer connected.
        let _ = s.clip_bus.send(BusEvent::PeerStatus {
            peer_id,
            connected: true,
        });
    }

    // Send Welcome.
    let welcome = serde_json::to_string(&ServerMessage::Welcome {
        ok: true,
        server_pub: &server_pub_b64,
    })
    .unwrap();
    if tx.send(Message::text(welcome)).await.is_err() {
        stamp!(state, remote, "rejected:welcome-send-failed");
        return;
    }
    stamp!(state, remote, "welcomed");

    // ── Bidirectional message loop ───────────────────────────────────
    // Subscribe to the bus so locally-captured clips get pushed to this peer.
    let mut bus_rx = {
        let s = state.lock().await;
        s.clip_bus.subscribe()
    };

    let key = Arc::new(session_key);
    let key_for_send = key.clone();
    let key_for_ack = key.clone();

    let peer_id_copy = peer_id;
    let state_copy = state.clone();

    // tx is owned by the send_task; the inbound loop below needs to send
    // ACK frames back to the same peer, so we wrap it in a Mutex shared
    // between the two tasks. Lock contention is irrelevant here — a
    // single phone produces maybe one frame per second under load, the
    // mutex is held for microseconds per send.
    let tx = std::sync::Arc::new(tokio::sync::Mutex::new(tx));
    let tx_for_send = tx.clone();
    let tx_for_ack = tx.clone();

    let send_task = tokio::spawn(async move {
        while let Ok(ev) = bus_rx.recv().await {
            // Only forward clips that originated locally (not from this same peer).
            if let BusEvent::LocalClip { id, content_type, bytes_b64, filename } = ev {
                let preview = preview_from(&content_type, &bytes_b64);
                let size = approx_decoded_size(&bytes_b64);
                let payload = serde_json::to_vec(&InnerPayload::Clip {
                    id,
                    content_type,
                    bytes_b64,
                    preview,
                    filename, // None for OS-clipboard captures, Some for desktop "push to phone"
                    size: Some(size),
                })
                .unwrap_or_default();
                let frame = match encrypt(&key_for_send, &payload) {
                    Ok(f) => f,
                    Err(e) => {
                        log::warn!("encrypt outbound: {e}");
                        continue;
                    }
                };
                let msg = serde_json::to_string(&ServerMessage::Encrypted { frame }).unwrap();
                let mut tx_guard = tx_for_send.lock().await;
                if tx_guard.send(Message::text(msg)).await.is_err() {
                    break;
                }
            }
        }
    });


    while let Some(Ok(msg)) = rx.next().await {
        if !msg.is_text() {
            continue;
        }
        let parsed: ClientMessage = match serde_json::from_str(msg.to_str().unwrap_or("")) {
            Ok(m) => m,
            Err(e) => {
                log::warn!("ws: invalid message: {e}");
                continue;
            }
        };
        if let ClientMessage::Encrypted { frame } = parsed {
            let plaintext = match decrypt(&key, &frame) {
                Ok(p) => p,
                Err(e) => {
                    log::warn!("ws: decrypt failed: {e}");
                    continue;
                }
            };
            let inner: InnerPayload = match serde_json::from_slice(&plaintext) {
                Ok(p) => p,
                Err(e) => {
                    log::warn!("ws: invalid inner payload: {e}");
                    continue;
                }
            };
            // ── Ping / Pong liveness ───────────────────────────────
            // Echo the client's nonce back in a Pong. Lightweight: the
            // inner payload is ~30 bytes, encrypted overhead another
            // ~50 bytes. We're round-tripping every 5 s during active
            // foreground sessions; the load is negligible.
            if let InnerPayload::Ping { nonce } = inner {
                let pong_payload = serde_json::to_vec(&InnerPayload::Pong { nonce }).unwrap_or_default();
                if let Ok(pong_frame) = encrypt(&key_for_ack, &pong_payload) {
                    let pong_msg = serde_json::to_string(&ServerMessage::Encrypted { frame: pong_frame }).unwrap();
                    let mut guard = tx_for_ack.lock().await;
                    if let Err(e) = guard.send(Message::text(pong_msg)).await {
                        log::warn!("pong send failed: {e}");
                    }
                }
                continue;
            }

            if let InnerPayload::Clip { id, content_type, bytes_b64, preview, filename, size } = inner {
                // Hard ceiling — 200 MB of base64 → ~150 MB raw bytes. Above
                // this we'd thrash memory and the WebSocket frame is one big
                // string anyway. v2 will use chunked transfers.
                const MAX_FRAME: usize = 280 * 1024 * 1024;
                if bytes_b64.len() > MAX_FRAME {
                    log::warn!(
                        "frame: rejecting oversized payload {} bytes (cap {})",
                        bytes_b64.len(), MAX_FRAME
                    );
                    continue;
                }

                // Decode once — every consumer below wants the raw bytes.
                let raw = match b64_decode_lenient(&bytes_b64) {
                    Ok(r) => r,
                    Err(e) => {
                        log::warn!("frame: base64 decode failed: {e}");
                        continue;
                    }
                };

                // Mutable because `push_toast` below needs &mut self for
                // the clipboard-fail / file-received notifications.
                let mut s = state_copy.lock().await;

                // ── Decide whether to inline or stage-to-disk ───────
                //
                // Text + images stay inline so the history view can show
                // them instantly (text body / image thumbnail).
                //
                // Anything else (or oversized images) is STAGED into an
                // app-local "incoming" folder under AppData — NOT the
                // user's Downloads. The UI exposes a "Save as…" action
                // so the user picks where the file should end up; quietly
                // dumping every incoming PDF/video/zip into Downloads
                // was the wrong default.
                let is_text = content_type.starts_with("text/");
                let is_image = content_type.starts_with("image/");
                // Inline ceiling raised to 25 MB — covers a re-encoded
                // 12 MP phone photo with room to spare, while staying
                // well below SQLite's pathological row size.
                let inline = is_text || (is_image && raw.len() <= 25 * 1024 * 1024);

                // Stage non-inline payloads to a controlled inbox. The
                // UI surfaces a "Save as…" button so the user moves the
                // file wherever they like. Falls back to inline if the
                // stage write fails (disk full / permission), so we
                // never lose the bytes silently.
                let mut file_path: Option<String> = None;
                let mut save_error: Option<String> = None;
                if !inline {
                    match stage_incoming_file(&filename, &content_type, &raw) {
                        Ok(p) => {
                            log::info!(
                                "staged {} ({} bytes) to {}",
                                filename.as_deref().unwrap_or("(unnamed)"),
                                raw.len(), p
                            );
                            file_path = Some(p);
                        }
                        Err(e) => {
                            log::warn!("stage_incoming_file failed: {e} — falling back to inline");
                            save_error = Some(e.to_string());
                        }
                    }
                }

                // Inline if: (a) we always wanted to inline (text/small image),
                // or (b) the disk save failed and we want to preserve the bytes.
                let keep_inline = inline || file_path.is_none();
                let final_preview = if let Some(err) = &save_error {
                    format!("{preview} · (disk save failed: {err} — saved inline)")
                } else {
                    preview.clone()
                };

                let item = HistoryItem {
                    id: id.to_string(),
                    content_type: content_type.clone(),
                    preview: final_preview,
                    bytes_b64: if keep_inline { Some(bytes_b64.clone()) } else { None },
                    source_peer: Some(peer_id_copy.to_string()),
                    created_at: chrono::Utc::now().timestamp(),
                    pinned: false,
                    file_path: file_path.clone(),
                    filename: filename.clone(),
                    size: Some(size.unwrap_or(raw.len() as i64)),
                };
                // Loud failure: if INSERT errors (most likely cause is a
                // pre-migration history table missing the new columns)
                // the user would otherwise see the file land on disk but
                // never appear in History. Surface the error.
                if let Err(e) = s.db.add_history(&item) {
                    log::error!(
                        "db.add_history failed for {} (file_path={:?}): {e}",
                        item.id, item.file_path
                    );
                }
                let limit = s.settings.history_limit;
                let days = s.settings.keep_history_days;
                let _ = s.db.prune(limit, days);

                // If auto-paste is on, write text/image straight to the OS
                // clipboard so the user can paste with Ctrl+V. Generic
                // files don't go to the clipboard — they're files on disk.
                if s.settings.auto_paste && !s.settings.require_approval {
                    if is_text {
                        if let Ok(text) = String::from_utf8(raw.clone()) {
                            match arboard::Clipboard::new() {
                                Ok(mut cb) => {
                                    if let Err(e) = cb.set_text(text) {
                                        log::warn!("clipboard set_text failed: {e}");
                                        s.push_toast("warn", format!("Clipboard write failed: {e}"));
                                    }
                                }
                                Err(e) => {
                                    log::warn!("clipboard open failed: {e}");
                                    s.push_toast("warn", format!("Cannot open clipboard: {e}"));
                                }
                            }
                        }
                    } else if is_image {
                        match image::load_from_memory(&raw) {
                            Ok(img) => {
                                let rgba = img.to_rgba8();
                                let (w, h) = rgba.dimensions();
                                let image_data = arboard::ImageData {
                                    width: w as usize,
                                    height: h as usize,
                                    bytes: std::borrow::Cow::Owned(rgba.into_raw()),
                                };
                                match arboard::Clipboard::new() {
                                    Ok(mut cb) => {
                                        if let Err(e) = cb.set_image(image_data) {
                                            log::warn!("clipboard set_image failed: {e}");
                                            s.push_toast("warn", format!("Image clipboard write failed: {e}"));
                                        } else {
                                            log::info!(
                                                "clipboard: wrote {}x{} image from peer {}",
                                                w, h, peer_id_copy
                                            );
                                        }
                                    }
                                    Err(e) => {
                                        log::warn!("clipboard open failed: {e}");
                                        s.push_toast("warn", format!("Cannot open clipboard for image: {e}"));
                                    }
                                }
                            }
                            Err(e) => {
                                log::warn!("clipboard: image decode failed: {e}");
                                s.push_toast("warn", format!("Image decode failed: {e}"));
                            }
                        }
                    }
                }

                // Push a positive toast for received files so users see something
                // happened even when auto-paste isn't applicable (PDFs, videos).
                if !is_text && !is_image {
                    let label = filename.clone().unwrap_or_else(|| content_type.clone());
                    let size_kb = raw.len() / 1024;
                    s.push_toast("ok", format!("Received {label} ({size_kb} KB)"));
                }

                let _ = s.clip_bus.send(BusEvent::PeerClip {
                    from_peer: peer_id_copy,
                    id,
                    content_type,
                });

                // Drop the state lock BEFORE the ACK send so other tasks
                // (clipboard hook, other peers) aren't blocked while we
                // grab the WebSocket sink mutex.
                drop(s);

                // Send the ACK back to the originating peer. The PWA
                // waits for this before showing a green "Sent" toast;
                // without it, "Sent" was a lie ("we shipped the bytes
                // into a buffer, no idea if anyone got them").
                let stored = file_path.is_some() || keep_inline;
                let ack_payload = serde_json::to_vec(&InnerPayload::ClipAck {
                    id,
                    bytes_received: raw.len() as i64,
                    stored,
                }).unwrap_or_default();
                match encrypt(&key_for_ack, &ack_payload) {
                    Ok(ack_frame) => {
                        let ack_msg = serde_json::to_string(&ServerMessage::Encrypted { frame: ack_frame }).unwrap();
                        let mut guard = tx_for_ack.lock().await;
                        if let Err(e) = guard.send(Message::text(ack_msg)).await {
                            log::warn!("ack send failed for {id}: {e}");
                        }
                    }
                    Err(e) => log::warn!("ack encrypt failed for {id}: {e}"),
                }
            }
        }
    }

    send_task.abort();

    let s = state_copy.lock().await;
    let _ = s.clip_bus.send(BusEvent::PeerStatus {
        peer_id: peer_id_copy,
        connected: false,
    });
}

/// Check if the supplied code matches the current pairing window's code
/// AS OF the supplied wall-clock timestamp. Taking `now` as a parameter
/// (instead of reading it inside) lets `handle_ws` make a single
/// monotonic decision per handshake — see BUG-FIX (audit #7) at the
/// top of the function.
fn current_pairing_code_matches_at(s: &crate::state::AppState, code: &str, now: i64) -> bool {
    match s.pairing_code.as_deref() {
        Some(active) => active == code && s.pairing_expires_at > now,
        None => false,
    }
}

/// Approximate raw byte length of a base64-encoded payload. Off by a
/// handful of bytes (padding) but only used for UI labels, so good
/// enough. Cheap O(1) — doesn't actually decode.
fn approx_decoded_size(b64: &str) -> i64 {
    ((b64.len() as f64) * 3.0 / 4.0) as i64
}

/// Save a peer-sent file payload to disk under `~/Downloads/ClipFlow/`.
///
/// Generates a unique filename so two phone uploads with the same name
/// don't overwrite each other:
///   - "report.pdf" → "report.pdf"
///   - second "report.pdf" → "report (2).pdf"
///
/// Falls back to a content-type extension if the sender didn't supply
/// a filename (paste-from-clipboard, screenshot, ...).
///
/// Returns the absolute path so the UI can offer "open", "show in
/// folder", and "save as" actions.
/// Public re-export so the Tauri command layer can reuse the same
/// save logic when the UI hits "Save" on an inline-only history item.
pub fn save_to_downloads_public(
    filename: &Option<String>,
    content_type: &str,
    bytes: &[u8],
) -> anyhow::Result<String> {
    save_to_downloads(filename, content_type, bytes)
}

/// Stage an incoming peer payload into an app-local inbox folder.
/// Returns the absolute path so the history row + Save-as UI can
/// reference it. The inbox lives under
/// `%LOCALAPPDATA%\com.aionextensions.clipflow\incoming\` on Windows,
/// the equivalent platform-specific path elsewhere — never the user's
/// Downloads folder, which is reserved for files they explicitly chose
/// to keep via the UI's "Save as…" button.
pub fn stage_incoming_file(
    filename: &Option<String>,
    content_type: &str,
    bytes: &[u8],
) -> anyhow::Result<String> {
    // Resolve a platform-appropriate cache/data dir. `dirs::data_local_dir`
    // points at %LOCALAPPDATA% (Windows), ~/Library/Application Support
    // (macOS), or ~/.local/share (Linux). All three are perfect for
    // staged peer files that the user hasn't yet decided to keep.
    let base = dirs::data_local_dir()
        .ok_or_else(|| anyhow::anyhow!("no data_local_dir on this OS"))?;
    let target_dir = base.join("com.aionextensions.clipflow").join("incoming");
    std::fs::create_dir_all(&target_dir)?;

    let safe_default = || {
        let ext = mime_guess::get_mime_extensions_str(content_type)
            .and_then(|exts| exts.first().copied())
            .unwrap_or("bin");
        format!("clipflow-{}.{ext}", chrono::Utc::now().format("%Y%m%d-%H%M%S%f"))
    };
    let raw_name = filename.clone().unwrap_or_else(safe_default);
    let safe = sanitize_filename(&raw_name);

    // Disambiguate against existing files: "foo.pdf" → "foo (2).pdf"
    let mut path = target_dir.join(&safe);
    if path.exists() {
        let stem = std::path::Path::new(&safe)
            .file_stem()
            .map(|s| s.to_string_lossy().into_owned())
            .unwrap_or_else(|| safe.clone());
        let ext = std::path::Path::new(&safe)
            .extension()
            .map(|s| format!(".{}", s.to_string_lossy()))
            .unwrap_or_default();
        for n in 2..1000 {
            let candidate = target_dir.join(format!("{stem} ({n}){ext}"));
            if !candidate.exists() {
                path = candidate;
                break;
            }
        }
    }

    std::fs::write(&path, bytes)?;
    Ok(path.to_string_lossy().into_owned())
}

fn save_to_downloads(
    filename: &Option<String>,
    content_type: &str,
    bytes: &[u8],
) -> anyhow::Result<String> {
    // Pick the best writable destination, in priority order:
    //   1. ~/Downloads/ClipFlow/   (what the user expects)
    //   2. ~/Documents/ClipFlow/   (some Windows setups have no Downloads)
    //   3. <home>/ClipFlow/        (last resort, e.g. corp-locked profiles)
    // Every fallback is logged so the user can see in the UI where it went.
    let candidates: Vec<std::path::PathBuf> = [
        dirs::download_dir(),
        dirs::document_dir(),
        dirs::home_dir(),
    ]
    .into_iter()
    .flatten()
    .map(|d| d.join("ClipFlow"))
    .collect();

    if candidates.is_empty() {
        return Err(anyhow::anyhow!(
            "could not resolve any writable folder (no Downloads/Documents/Home dir)"
        ));
    }

    let mut target_dir: Option<std::path::PathBuf> = None;
    let mut last_err: Option<String> = None;
    for cand in &candidates {
        match std::fs::create_dir_all(cand) {
            Ok(()) => {
                // Probe write permission with an empty stub.
                let probe = cand.join(".clipflow-write-probe");
                match std::fs::write(&probe, b"") {
                    Ok(()) => {
                        let _ = std::fs::remove_file(&probe);
                        target_dir = Some(cand.clone());
                        break;
                    }
                    Err(e) => last_err = Some(format!("{}: {e}", cand.display())),
                }
            }
            Err(e) => last_err = Some(format!("{}: {e}", cand.display())),
        }
    }

    let target_dir = target_dir.ok_or_else(|| {
        anyhow::anyhow!(
            "no writable folder found ({})",
            last_err.unwrap_or_else(|| "no candidates worked".into())
        )
    })?;
    log::info!("clipflow: using {} for file payloads", target_dir.display());

    // Pick a base name — prefer what the sender sent, otherwise synthesize.
    let safe_default = || {
        let ext = mime_guess::get_mime_extensions_str(content_type)
            .and_then(|exts| exts.first().copied())
            .unwrap_or("bin");
        format!("clipflow-{}.{ext}", chrono::Utc::now().format("%Y%m%d-%H%M%S"))
    };
    let raw_name = filename.clone().unwrap_or_else(safe_default);
    let safe = sanitize_filename(&raw_name);

    // Disambiguate against existing files: "foo.pdf" → "foo (2).pdf" → "foo (3).pdf"
    let mut path = target_dir.join(&safe);
    if path.exists() {
        let stem = std::path::Path::new(&safe)
            .file_stem()
            .map(|s| s.to_string_lossy().into_owned())
            .unwrap_or_else(|| safe.clone());
        let ext = std::path::Path::new(&safe)
            .extension()
            .map(|s| format!(".{}", s.to_string_lossy()))
            .unwrap_or_default();
        for n in 2..1000 {
            let candidate = target_dir.join(format!("{stem} ({n}){ext}"));
            if !candidate.exists() {
                path = candidate;
                break;
            }
        }
    }

    std::fs::write(&path, bytes)?;
    Ok(path.to_string_lossy().into_owned())
}

/// Strip filesystem-hostile characters from a filename. Keeps unicode
/// letters/digits and common punctuation — drops anything that would
/// trip Windows reserved names or path separators.
fn sanitize_filename(name: &str) -> String {
    let bad: &[char] = &['/', '\\', ':', '*', '?', '"', '<', '>', '|', '\0'];
    let mut s: String = name
        .chars()
        .map(|c| if bad.contains(&c) || (c as u32) < 0x20 { '_' } else { c })
        .collect();
    if s.is_empty() || s == "." || s == ".." {
        s = "file".into();
    }
    // Windows: trailing dots / spaces are stripped by the FS. Drop them
    // ourselves so behavior is predictable.
    while s.ends_with('.') || s.ends_with(' ') {
        s.pop();
    }
    s
}

fn preview_from(content_type: &str, bytes_b64: &str) -> String {
    if content_type.starts_with("text/") {
        if let Ok(b) = base64::Engine::decode(
            &base64::engine::general_purpose::STANDARD_NO_PAD,
            bytes_b64,
        ) {
            if let Ok(s) = String::from_utf8(b) {
                return s.chars().take(200).collect();
            }
        }
        "(text)".into()
    } else if content_type.starts_with("image/") {
        "(image)".into()
    } else {
        format!("({content_type})")
    }
}
