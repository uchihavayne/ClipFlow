//! Tauri commands exposed to the React webview.

use crate::crypto::random_pairing_code;
use crate::db::HistoryItem;
use crate::peer::Peer;
use crate::state::{Settings, SharedState};
use serde::{Deserialize, Serialize};
use tauri::State;
use uuid::Uuid;

#[derive(Debug, Serialize)]
pub struct LocalEndpoint {
    pub ip: String,
    pub port: u16,
    pub server_pub: String,
}

#[tauri::command]
pub async fn get_local_endpoint(state: State<'_, SharedState>) -> Result<LocalEndpoint, String> {
    let s = state.lock().await;
    let ip = local_ip_address::local_ip()
        .map_err(|e| format!("could not detect local IP: {e}"))?
        .to_string();
    let port = s
        .server_port
        .ok_or_else(|| "server not yet started".to_string())?;
    Ok(LocalEndpoint {
        ip,
        port,
        server_pub: s.identity.public_b64(),
    })
}

#[derive(Debug, Serialize)]
pub struct PairingPayload {
    pub code: String,           // 6-digit shown on screen
    pub expires_at: i64,        // unix seconds
    pub url: String,            // http URL phone visits (loads PWA)
    pub ws_url: String,         // ws URL phone connects after pairing
    pub server_pub: String,     // server's X25519 pubkey
    /// Self-contained payload for the QR code — includes everything a fresh
    /// phone needs to install the PWA + complete the handshake.
    pub qr_payload: String,
}

#[tauri::command]
pub async fn get_pairing_payload(state: State<'_, SharedState>) -> Result<PairingPayload, String> {
    let mut s = state.lock().await;
    let now = chrono::Utc::now().timestamp();
    let code = random_pairing_code();
    let expires_at = now + 5 * 60; // 5 minute window
    s.pairing_code = Some(code.clone());
    s.pairing_expires_at = expires_at;

    let ip = local_ip_address::local_ip()
        .map_err(|e| format!("could not detect local IP: {e}"))?
        .to_string();
    let port = s
        .server_port
        .ok_or_else(|| "server not yet started".to_string())?;
    let url = format!("http://{}:{}", ip, port);
    let ws_url = format!("ws://{}:{}/ws", ip, port);
    let server_pub = s.identity.public_b64();
    // QR-friendly URL — the PWA reads the query string on first load and
    // auto-starts the WebSocket handshake.
    let qr_payload = format!(
        "{}/#/pair?code={}&pub={}",
        url, code, server_pub
    );
    Ok(PairingPayload {
        code,
        expires_at,
        url,
        ws_url,
        server_pub,
        qr_payload,
    })
}

#[tauri::command]
pub async fn list_peers(state: State<'_, SharedState>) -> Result<Vec<Peer>, String> {
    let s = state.lock().await;
    Ok(s.peers.values().cloned().collect())
}

#[tauri::command]
pub async fn rename_peer(
    state: State<'_, SharedState>,
    peer_id: String,
    nickname: String,
) -> Result<(), String> {
    let id = Uuid::parse_str(&peer_id).map_err(|e| e.to_string())?;
    let mut s = state.lock().await;
    if let Some(p) = s.peers.get_mut(&id) {
        p.nickname = nickname;
        let p_clone = p.clone();
        s.db.save_peer(&p_clone).map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub async fn remove_peer(
    state: State<'_, SharedState>,
    peer_id: String,
) -> Result<(), String> {
    let id = Uuid::parse_str(&peer_id).map_err(|e| e.to_string())?;
    let mut s = state.lock().await;
    s.peers.remove(&id);
    s.db.delete_peer(&id).map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub async fn list_history(
    state: State<'_, SharedState>,
    limit: Option<u32>,
) -> Result<Vec<HistoryItem>, String> {
    let s = state.lock().await;
    s.db.list_history(limit.unwrap_or(200))
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn pin_history_item(
    state: State<'_, SharedState>,
    id: String,
    pinned: bool,
) -> Result<(), String> {
    let s = state.lock().await;
    s.db.pin_history(&id, pinned).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn clear_history(
    state: State<'_, SharedState>,
    keep_pinned: bool,
) -> Result<(), String> {
    let s = state.lock().await;
    s.db.clear_history(keep_pinned).map_err(|e| e.to_string())
}

#[derive(Debug, Deserialize)]
#[allow(dead_code)] // peer_id reserved for targeted-send in a future version
pub struct SendPayload {
    pub peer_id: String,
    pub content_type: String,
    pub bytes_b64: String,
}

#[tauri::command]
pub async fn send_to_peer(
    state: State<'_, SharedState>,
    payload: SendPayload,
) -> Result<(), String> {
    use crate::state::BusEvent;
    let s = state.lock().await;
    let _ = s.clip_bus.send(BusEvent::LocalClip {
        id: Uuid::new_v4(),
        content_type: payload.content_type,
        bytes_b64: payload.bytes_b64,
        filename: None,
    });
    Ok(())
}

#[tauri::command]
pub async fn set_setting(
    state: State<'_, SharedState>,
    key: String,
    value: String,
) -> Result<Settings, String> {
    let mut s = state.lock().await;
    s.db.save_setting(&key, &value).map_err(|e| e.to_string())?;
    // Reload + cache
    let updated = s.db.load_settings().map_err(|e| e.to_string())?;
    s.settings = updated.clone();
    Ok(updated)
}

#[tauri::command]
pub async fn get_settings(state: State<'_, SharedState>) -> Result<Settings, String> {
    let s = state.lock().await;
    Ok(s.settings.clone())
}

/// Drain any queued toasts the server has accumulated since the last
/// poll. Called from the desktop UI on a 1 s interval; messages are
/// shown as non-blocking notifications. See `state.push_toast`.
/// Import history items from a JSON backup (the inverse of the
/// Settings → Export button). Existing items with the same id are
/// preserved — the import is additive, not destructive. Pinned items
/// from the backup are restored as pinned.
#[tauri::command]
pub async fn import_history(
    state: State<'_, SharedState>,
    items: Vec<serde_json::Value>,
) -> Result<usize, String> {
    let s = state.lock().await;
    let mut imported = 0usize;
    for v in items {
        // Be defensive about backup format drift — fall back to
        // sensible defaults if a field is missing rather than aborting
        // the entire import.
        let id = v.get("id").and_then(|x| x.as_str()).map(|x| x.to_string());
        let content_type = v.get("content_type").and_then(|x| x.as_str()).unwrap_or("text/plain").to_string();
        let preview = v.get("preview").and_then(|x| x.as_str()).unwrap_or("").to_string();
        let bytes_b64 = v.get("bytes_b64").and_then(|x| x.as_str()).map(|x| x.to_string());
        let source_peer = v.get("source_peer").and_then(|x| x.as_str()).map(|x| x.to_string());
        let created_at = v.get("created_at").and_then(|x| x.as_i64()).unwrap_or_else(|| chrono::Utc::now().timestamp());
        let pinned = v.get("pinned").and_then(|x| x.as_bool()).unwrap_or(false);
        let file_path = v.get("file_path").and_then(|x| x.as_str()).map(|x| x.to_string());
        let filename = v.get("filename").and_then(|x| x.as_str()).map(|x| x.to_string());
        let size = v.get("size").and_then(|x| x.as_i64());
        let Some(id) = id else { continue };
        let item = crate::db::HistoryItem {
            id, content_type, preview, bytes_b64, source_peer,
            created_at, pinned, file_path, filename, size,
        };
        if s.db.add_history(&item).is_ok() {
            imported += 1;
        }
    }
    Ok(imported)
}

#[tauri::command]
pub async fn pop_pending_toasts(
    state: State<'_, SharedState>,
) -> Result<Vec<crate::state::PendingToast>, String> {
    let mut s = state.lock().await;
    Ok(std::mem::take(&mut s.pending_toasts))
}

/// Snapshot of the last ~50 WebSocket attempts the server saw. Returned
/// non-destructively (Pair tab polls; we keep the history visible).
#[tauri::command]
pub async fn get_ws_attempts(
    state: State<'_, SharedState>,
) -> Result<Vec<crate::state::WsAttempt>, String> {
    let s = state.lock().await;
    Ok(s.ws_attempts.clone())
}

/// Lightweight statistics for the History page's summary card. Counts
/// computed inline against the SQLite table — fast for the typical
/// few-hundred-row history.
#[derive(Debug, Serialize)]
pub struct Stats {
    pub total: u32,
    pub today: u32,
    pub from_peers_today: u32,
    pub total_bytes_today: i64,
    pub paired_peers: u32,
    pub online_peers: u32,
}

#[tauri::command]
pub async fn get_stats(state: State<'_, SharedState>) -> Result<Stats, String> {
    let s = state.lock().await;
    // Day boundary at local midnight, expressed as a unix timestamp.
    let now = chrono::Local::now();
    let midnight = now.date_naive()
        .and_hms_opt(0, 0, 0)
        .map(|nd| nd.and_local_timezone(now.timezone()).single())
        .flatten()
        .map(|dt| dt.timestamp())
        .unwrap_or(0);
    let history = s.db.list_history(10000).map_err(|e| e.to_string())?;
    let mut total = 0u32;
    let mut today = 0u32;
    let mut from_peers_today = 0u32;
    let mut total_bytes_today: i64 = 0;
    for item in &history {
        total += 1;
        if item.created_at >= midnight {
            today += 1;
            if item.source_peer.is_some() { from_peers_today += 1; }
            total_bytes_today += item.size.unwrap_or(0);
        }
    }
    let now_unix = chrono::Utc::now().timestamp();
    let online_peers = s.peers.values()
        .filter(|p| p.last_seen.map(|ts| now_unix - ts < 60).unwrap_or(false))
        .count() as u32;
    Ok(Stats {
        total,
        today,
        from_peers_today,
        total_bytes_today,
        paired_peers: s.peers.len() as u32,
        online_peers,
    })
}

/// Toggle "Start with Windows / macOS / Linux at login". Persists the
/// preference + actually enables/disables the autostart registration
/// via tauri-plugin-autostart.
#[tauri::command]
pub async fn set_autostart(
    app: tauri::AppHandle,
    state: State<'_, SharedState>,
    enabled: bool,
) -> Result<(), String> {
    use tauri_plugin_autostart::ManagerExt;
    let manager = app.autolaunch();
    if enabled {
        manager.enable().map_err(|e| format!("enable autostart: {e}"))?;
    } else {
        manager.disable().map_err(|e| format!("disable autostart: {e}"))?;
    }
    // Persist for parity with the other settings.
    let mut s = state.lock().await;
    s.db.save_setting("auto_start", if enabled { "true" } else { "false" })
        .map_err(|e| e.to_string())?;
    s.settings.auto_start = enabled;
    Ok(())
}

/// Quick wrapper that exposes the actual current state of the OS-level
/// auto-start registration — used by the Settings page on mount so the
/// toggle reflects reality even if the user disabled it via Task
/// Manager → Startup apps.
#[tauri::command]
pub async fn is_autostart_enabled(app: tauri::AppHandle) -> Result<bool, String> {
    use tauri_plugin_autostart::ManagerExt;
    app.autolaunch().is_enabled().map_err(|e| format!("query autostart: {e}"))
}

/// Write a clipboard payload (from a history item) directly to the OS
/// clipboard. Lets the React UI hand the user an "open this image / copy
/// this text" affordance from the history list without going through the
/// peer plumbing.
///
/// Accepts both text/* (decoded UTF-8 → `set_text`) and image/* (PNG or
/// JPEG bytes → decoded to RGBA → `set_image`). Base64 may be either
/// URL-safe or standard, with or without padding — we accept both so a
/// future client that switches alphabets won't silently corrupt items.
/// Open a file with the OS default handler (Windows: shell association,
/// macOS: `open`, Linux: `xdg-open`). Used by the History UI's "Open"
/// button so the user can preview a PDF / video / ZIP without leaving
/// ClipFlow.
#[tauri::command]
pub async fn open_path(path: String) -> Result<(), String> {
    opener::open(&path).map_err(|e| format!("open failed: {e}"))
}

/// Reveal a file in the OS file manager (Explorer / Finder / Files),
/// scrolled to and highlighting the file. Falls back to opening the
/// containing folder if the platform doesn't support the highlight.
#[tauri::command]
pub async fn reveal_path(path: String) -> Result<(), String> {
    let p = std::path::Path::new(&path);
    if !p.exists() {
        return Err(format!("file no longer exists: {path}"));
    }
    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("explorer")
            .arg("/select,")
            .arg(&path)
            .spawn()
            .map_err(|e| format!("explorer failed: {e}"))?;
        return Ok(());
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg("-R")
            .arg(&path)
            .spawn()
            .map_err(|e| format!("open -R failed: {e}"))?;
        return Ok(());
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        // Best we can do on Linux: open the containing directory.
        if let Some(parent) = p.parent() {
            opener::open(parent).map_err(|e| format!("open parent failed: {e}"))?;
        }
        Ok(())
    }
}

/// Read a file from disk and return its bytes base64-encoded. Used by
/// the desktop UI's "save as" + "share to peer" buttons — they don't
/// have direct fs access from the React side.
#[tauri::command]
pub async fn read_file_b64(path: String) -> Result<String, String> {
    use base64::Engine as _;
    let bytes = std::fs::read(&path).map_err(|e| format!("read failed: {e}"))?;
    Ok(base64::engine::general_purpose::STANDARD_NO_PAD.encode(&bytes))
}

/// Force-save a history item's inline payload to disk and return the
/// resolved path. Used by the desktop UI's "Save" button when the
/// server's auto-save fell back to inline storage (e.g. Downloads dir
/// not resolvable on first boot). Always-on, deterministic path: we
/// don't need a save dialog because the user already has a Downloads
/// shortcut and ClipFlow has its own subfolder.
///
/// Why a backend command instead of a browser `<a download>` link:
/// Tauri's WebView2 (Windows) silently drops `<a download>` clicks for
/// blob URLs above a small size threshold. Going through Rust + arboard
/// is the only way to guarantee the bytes actually land on disk.
/// Copy a file from one path to another. Used by the "Save as…" flow:
/// the frontend opens a Tauri save-dialog, hands us back the chosen
/// destination, and we copy the staged file there. Cross-device safe
/// (uses `std::fs::copy` not rename).
#[tauri::command]
pub async fn copy_file(src: String, dst: String) -> Result<(), String> {
    // BUG-FIX (audit #9): defend against symlinks pointing somewhere
    // surprising. The `incoming/` folder is app-controlled but a savvy
    // attacker who can drop files into it could, before our copy
    // happens, swap the file for a symlink to anything readable by the
    // user (their ssh key, their browser cookies, …). `symlink_metadata`
    // tells us about the entry itself without following the link.
    let src_p = std::path::Path::new(&src);
    let meta = std::fs::symlink_metadata(src_p)
        .map_err(|e| format!("source no longer exists: {e}"))?;
    if meta.file_type().is_symlink() {
        return Err("source is a symlink — refusing for safety".into());
    }
    if !meta.is_file() {
        return Err("source is not a regular file".into());
    }

    let dst_p = std::path::Path::new(&dst);
    if let Some(parent) = dst_p.parent() {
        if !parent.as_os_str().is_empty() && !parent.exists() {
            std::fs::create_dir_all(parent).map_err(|e| format!("mkdir parent: {e}"))?;
        }
    }
    std::fs::copy(src_p, dst_p).map_err(|e| format!("copy: {e}"))?;
    Ok(())
}

/// Write raw bytes (base64-decoded) to a user-chosen path. Used by
/// "Save as…" on inline history items (text body, small image) where
/// there's no staged source file to copy from.
#[tauri::command]
pub async fn write_b64_to_path(bytes_b64: String, dst: String) -> Result<(), String> {
    use base64::Engine as _;
    let normalized: String = bytes_b64
        .chars()
        .map(|c| match c {
            '-' => '+',
            '_' => '/',
            other => other,
        })
        .filter(|c| !c.is_whitespace())
        .collect();
    let stripped = normalized.trim_end_matches('=');
    let raw = base64::engine::general_purpose::STANDARD_NO_PAD
        .decode(stripped)
        .map_err(|e| format!("base64 decode: {e}"))?;
    let dst_p = std::path::Path::new(&dst);
    if let Some(parent) = dst_p.parent() {
        if !parent.as_os_str().is_empty() && !parent.exists() {
            std::fs::create_dir_all(parent).map_err(|e| format!("mkdir parent: {e}"))?;
        }
    }
    std::fs::write(dst_p, &raw).map_err(|e| format!("write: {e}"))?;
    Ok(())
}

/// Push a file (chosen via the desktop's open-dialog or drag-drop) to
/// every connected peer. We read the file from disk, base64-encode it,
/// and publish a `BusEvent::LocalClip` — the same machinery that pushes
/// clipboard text out to peers. Each connected phone receives it as a
/// regular Clip and either previews (image), opens (PDF/file), or
/// stores it depending on size.
///
/// Returns the byte count actually pushed so the UI can show "Sent X MB".
#[tauri::command]
pub async fn push_file_to_peers(
    state: tauri::State<'_, crate::state::SharedState>,
    path: String,
) -> Result<u64, String> {
    use base64::Engine as _;
    let bytes = std::fs::read(&path).map_err(|e| format!("read failed: {e}"))?;
    let size = bytes.len() as u64;

    // Guess content type from extension; falls back to octet-stream.
    let content_type = mime_guess::from_path(&path)
        .first_or_octet_stream()
        .essence_str()
        .to_string();
    let filename = std::path::Path::new(&path)
        .file_name()
        .map(|n| n.to_string_lossy().into_owned());

    // Encode and publish. The bus event listeners (WebSocket sender
    // tasks for each connected peer) will pick this up automatically.
    let bytes_b64 = base64::engine::general_purpose::STANDARD_NO_PAD.encode(&bytes);
    let s = state.lock().await;
    let _ = s.clip_bus.send(crate::state::BusEvent::LocalClip {
        id: uuid::Uuid::new_v4(),
        content_type: content_type.clone(),
        bytes_b64,
        filename: filename.clone(),
    });
    log::info!(
        "push_file_to_peers: {} ({} bytes, type={}, filename={:?})",
        path, size, content_type, filename
    );
    Ok(size)
}

/// Convenience: push arbitrary inline bytes to every peer. Same as
/// `push_file_to_peers` but the caller supplies the bytes directly —
/// useful for "send selected text" or paste-an-image scenarios where
/// there's no file on disk.
#[tauri::command]
pub async fn push_b64_to_peers(
    state: tauri::State<'_, crate::state::SharedState>,
    content_type: String,
    bytes_b64: String,
) -> Result<u64, String> {
    let size = ((bytes_b64.len() as f64) * 3.0 / 4.0) as u64;
    let s = state.lock().await;
    let _ = s.clip_bus.send(crate::state::BusEvent::LocalClip {
        id: uuid::Uuid::new_v4(),
        content_type,
        bytes_b64,
        filename: None,
    });
    Ok(size)
}

/// Copy a staged file (from the app-local `incoming/` folder) into the
/// user's Downloads/ClipFlow/ folder. Called when the user clicks
/// "Save to Downloads" on a history row.
///
/// We copy rather than move so the user can save the same file to
/// multiple locations if they want; the staged copy stays available
/// until they clear history.
///
/// Returns the destination path so the UI can echo it back to the user
/// (and offer to open the folder).
#[tauri::command]
pub async fn save_staged_to_downloads(src_path: String) -> Result<String, String> {
    let src = std::path::Path::new(&src_path);
    if !src.exists() {
        return Err(format!("file no longer exists: {src_path}"));
    }
    let downloads = dirs::download_dir()
        .ok_or_else(|| "no downloads dir on this OS".to_string())?;
    let target_dir = downloads.join("ClipFlow");
    std::fs::create_dir_all(&target_dir).map_err(|e| format!("mkdir: {e}"))?;

    let original_name = src.file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .ok_or_else(|| "src has no filename".to_string())?;

    // Disambiguate target — same logic as stage_incoming_file.
    let mut dst = target_dir.join(&original_name);
    if dst.exists() {
        let stem = std::path::Path::new(&original_name)
            .file_stem()
            .map(|s| s.to_string_lossy().into_owned())
            .unwrap_or_else(|| original_name.clone());
        let ext = std::path::Path::new(&original_name)
            .extension()
            .map(|s| format!(".{}", s.to_string_lossy()))
            .unwrap_or_default();
        for n in 2..1000 {
            let candidate = target_dir.join(format!("{stem} ({n}){ext}"));
            if !candidate.exists() {
                dst = candidate;
                break;
            }
        }
    }

    std::fs::copy(src, &dst).map_err(|e| format!("copy: {e}"))?;
    Ok(dst.to_string_lossy().into_owned())
}

/// Probe whether the local server is actually accepting TCP connections
/// on its bound port. Run from Rust (instead of `fetch()` in the
/// webview) because Tauri's CSP rejects cross-origin requests from
/// `tauri://localhost` to a raw http://... endpoint — even when it's
/// the same machine. The webview probe would falsely report "No"
/// regardless of the server's actual state.
#[tauri::command]
pub async fn probe_local_server(
    state: tauri::State<'_, crate::state::SharedState>,
) -> Result<bool, String> {
    let port = {
        let s = state.lock().await;
        s.server_port
    };
    let Some(port) = port else {
        return Err("server not started".into());
    };
    // Two probes — one against loopback (proves the server task is alive)
    // and one against the real LAN IP (proves it's also reachable from
    // outside this process, which is what the phone needs).
    let addr_local: std::net::SocketAddr = format!("127.0.0.1:{port}").parse()
        .map_err(|e: std::net::AddrParseError| e.to_string())?;
    let lan_ip = local_ip_address::local_ip().map_err(|e| e.to_string())?;
    let addr_lan: std::net::SocketAddr = format!("{lan_ip}:{port}").parse()
        .map_err(|e: std::net::AddrParseError| e.to_string())?;

    let timeout = std::time::Duration::from_millis(1500);
    let loopback_ok = std::net::TcpStream::connect_timeout(&addr_local, timeout).is_ok();
    let lan_ok = std::net::TcpStream::connect_timeout(&addr_lan, timeout).is_ok();

    Ok(loopback_ok && lan_ok)
}

/// Windows-only: check whether a `ClipFlow` inbound firewall rule exists.
/// Without this rule, the LAN can't reach our WebSocket port — the symptom
/// in the PWA's connection log is `ws:closed code=1006 open timeout`,
/// which looks like a server bug but is actually Windows blocking inbound
/// TCP packets. Surfacing this in the desktop UI lets the user fix it
/// with one click instead of guessing.
#[tauri::command]
pub async fn check_firewall_rule() -> Result<bool, String> {
    #[cfg(target_os = "windows")]
    {
        // BUG-FIX: `-WindowStyle Hidden` alone isn't enough — Windows
        // still flashes a brief console window when the user opens the
        // Pair tab, which feels like malware. The real fix is the
        // `CREATE_NO_WINDOW` process-creation flag (0x08000000) via
        // CommandExt, which the OS honours unconditionally.
        let probe = tokio::task::spawn_blocking(|| {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x08000000;
            std::process::Command::new("powershell")
                .creation_flags(CREATE_NO_WINDOW)
                .args([
                    "-NoProfile",
                    "-NonInteractive",
                    "-WindowStyle", "Hidden",
                    "-Command",
                    "if (Get-NetFirewallRule -DisplayName 'ClipFlow' -ErrorAction SilentlyContinue) { 'yes' } else { 'no' }",
                ])
                .output()
        });
        let output = match tokio::time::timeout(
            std::time::Duration::from_secs(5),
            probe,
        ).await {
            Ok(Ok(Ok(o))) => o,
            Ok(Ok(Err(e))) => return Err(format!("powershell invoke failed: {e}")),
            Ok(Err(e)) => return Err(format!("powershell task joined with error: {e}")),
            Err(_) => return Err("firewall check timed out (5s)".into()),
        };
        let stdout = String::from_utf8_lossy(&output.stdout);
        let trimmed = stdout.trim();
        return Ok(trimmed == "yes");
    }
    #[cfg(not(target_os = "windows"))]
    {
        Ok(true)
    }
}

/// Windows-only: pop a UAC prompt and add an inbound TCP rule for the
/// current port. Allows any local-network profile so the phone on the
/// same WiFi can actually reach us. Returns once the elevated process
/// finishes (or fails — we don't try to differentiate "user clicked no"
/// from "real error", the next `check_firewall_rule` call will tell the
/// truth either way).
#[tauri::command]
pub async fn add_firewall_rule(port: u16) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        // Single-quoted argument to PowerShell so it parses verbatim.
        // The inner Start-Process -Verb RunAs is the bit that triggers
        // the UAC consent prompt the user has to click "Yes" on.
        let inner = format!(
            "New-NetFirewallRule -DisplayName 'ClipFlow' -Direction Inbound -LocalPort {port} -Protocol TCP -Action Allow -Profile Any | Out-Null"
        );
        let runas = format!(
            "Start-Process powershell -Verb RunAs -WindowStyle Hidden -Wait -ArgumentList '-NoProfile','-Command',\"{}\"",
            inner.replace('"', "`\"")
        );
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        let status = std::process::Command::new("powershell")
            .creation_flags(CREATE_NO_WINDOW)
            .args(["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", &runas])
            .status()
            .map_err(|e| format!("powershell invoke failed: {e}"))?;
        if !status.success() {
            return Err(format!(
                "elevated powershell exited with {status} — did you click 'No' on the UAC prompt?"
            ));
        }
        return Ok(());
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = port;
        Ok(())
    }
}

#[tauri::command]
pub async fn save_b64_to_file(
    content_type: String,
    bytes_b64: String,
    filename: Option<String>,
) -> Result<String, String> {
    use base64::Engine as _;
    let normalized: String = bytes_b64
        .chars()
        .map(|c| match c {
            '-' => '+',
            '_' => '/',
            other => other,
        })
        .filter(|c| !c.is_whitespace())
        .collect();
    let stripped = normalized.trim_end_matches('=');
    let raw = base64::engine::general_purpose::STANDARD_NO_PAD
        .decode(stripped)
        .map_err(|e| format!("base64 decode: {e}"))?;

    crate::server::save_to_downloads_public(&filename, &content_type, &raw)
        .map_err(|e| format!("save failed: {e}"))
}

#[tauri::command]
pub async fn copy_to_clipboard(content_type: String, bytes_b64: String) -> Result<(), String> {
    use base64::Engine as _;
    // Normalize URL-safe → standard, then strip padding so STANDARD_NO_PAD works.
    let normalized: String = bytes_b64
        .chars()
        .map(|c| match c {
            '-' => '+',
            '_' => '/',
            other => other,
        })
        .filter(|c| !c.is_whitespace())
        .collect();
    let stripped = normalized.trim_end_matches('=');
    let raw = base64::engine::general_purpose::STANDARD_NO_PAD
        .decode(stripped)
        .map_err(|e| format!("base64 decode: {e}"))?;

    if content_type.starts_with("text/") {
        let text = String::from_utf8(raw).map_err(|e| format!("not utf8: {e}"))?;
        let mut cb = arboard::Clipboard::new().map_err(|e| format!("clipboard open: {e}"))?;
        cb.set_text(text).map_err(|e| format!("set_text: {e}"))?;
        Ok(())
    } else if content_type.starts_with("image/") {
        let img = image::load_from_memory(&raw).map_err(|e| format!("image decode: {e}"))?;
        let rgba = img.to_rgba8();
        let (w, h) = rgba.dimensions();
        let image_data = arboard::ImageData {
            width: w as usize,
            height: h as usize,
            bytes: std::borrow::Cow::Owned(rgba.into_raw()),
        };
        let mut cb = arboard::Clipboard::new().map_err(|e| format!("clipboard open: {e}"))?;
        cb.set_image(image_data).map_err(|e| format!("set_image: {e}"))?;
        Ok(())
    } else {
        Err(format!("unsupported content_type: {content_type}"))
    }
}
