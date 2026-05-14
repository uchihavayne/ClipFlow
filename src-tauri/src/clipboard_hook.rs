//! System clipboard watcher.
//!
//! Polls `arboard::Clipboard` once per second (the OS doesn't expose a
//! cross-platform change event without elevated privileges, and 1s is cheap
//! for a tray app). On change, the new payload is base64-encoded and
//! broadcast over `clip_bus`; each peer's WebSocket session forwards it
//! encrypted to that peer.
//!
//! Two payload kinds are watched:
//!   - text/plain — UTF-8 string
//!   - image/png  — arboard returns RGBA8 raw bytes; we re-encode to PNG so
//!     phones (which can't decode RGBA) display + paste it natively.
//!
//! Dedupe rule: skip any payload that the server *just* wrote into the
//! clipboard from a peer (otherwise we echo it right back, creating a loop).
//! We detect this by comparing against the latest history row whose
//! `source_peer` is set.

use crate::db::HistoryItem;
use crate::state::{BusEvent, SharedState};
use anyhow::Result;
use base64::Engine as _;
use std::io::Cursor;
use std::time::Duration;
use uuid::Uuid;

pub async fn watch(state: SharedState) -> Result<()> {
    let mut clipboard = match arboard::Clipboard::new() {
        Ok(c) => c,
        Err(e) => {
            log::warn!("clipboard hook: cannot open clipboard: {e}");
            return Err(anyhow::anyhow!("clipboard not available"));
        }
    };

    let mut last_text = String::new();
    // Image dedupe by a 16-byte fingerprint (sha256 first 16 of RGBA bytes).
    // We don't want to keep the full image in memory between polls.
    let mut last_image_fp: Option<[u8; 16]> = None;

    loop {
        tokio::time::sleep(Duration::from_millis(1000)).await;

        // ── Text branch ─────────────────────────────────────────────
        if let Ok(text) = clipboard.get_text() {
            if !text.is_empty() && text != last_text {
                last_text = text.clone();
                handle_text_change(&state, &text).await;
                // If we just observed a text change we won't also re-check
                // image this tick — the system clipboard typically holds one
                // dominant format and arboard's get_image would otherwise
                // return the previous image and trigger a phantom send.
                continue;
            }
        }

        // ── Image branch ────────────────────────────────────────────
        if let Ok(img) = clipboard.get_image() {
            // Fingerprint the raw RGBA so we can dedupe without retaining it.
            use sha2::{Digest, Sha256};
            let mut hasher = Sha256::new();
            hasher.update((img.width as u64).to_le_bytes());
            hasher.update((img.height as u64).to_le_bytes());
            hasher.update(&*img.bytes);
            let digest = hasher.finalize();
            let mut fp = [0u8; 16];
            fp.copy_from_slice(&digest[..16]);

            if last_image_fp == Some(fp) {
                continue;
            }
            last_image_fp = Some(fp);

            handle_image_change(&state, img.width, img.height, &img.bytes).await;
        }
    }
}

async fn handle_text_change(state: &SharedState, text: &str) {
    let id = Uuid::new_v4();
    let bytes_b64 = base64::engine::general_purpose::STANDARD_NO_PAD.encode(text.as_bytes());

    let s = state.lock().await;

    // Skip if this exact text just came in from a peer — dedupe loop.
    if let Ok(items) = s.db.list_history(1) {
        if let Some(top) = items.first() {
            if top.source_peer.is_some()
                && top.content_type == "text/plain"
                && top.preview == text.chars().take(200).collect::<String>()
            {
                return;
            }
        }
    }

    let item = HistoryItem {
        id: id.to_string(),
        content_type: "text/plain".into(),
        preview: text.chars().take(200).collect(),
        bytes_b64: Some(bytes_b64.clone()),
        source_peer: None,
        created_at: chrono::Utc::now().timestamp(),
        pinned: false,
        // Locally-captured clipboard items are always inline — no file
        // backing, no original filename, size derived from utf8 length.
        file_path: None,
        filename: None,
        size: Some(text.len() as i64),
    };
    let _ = s.db.add_history(&item);
    let limit = s.settings.history_limit;
    let days = s.settings.keep_history_days;
    let _ = s.db.prune(limit, days);

    let _ = s.clip_bus.send(BusEvent::LocalClip {
        id,
        content_type: "text/plain".into(),
        bytes_b64,
        filename: None,
    });
}

async fn handle_image_change(state: &SharedState, width: usize, height: usize, rgba: &[u8]) {
    // Encode raw RGBA to PNG so the receiver can render/paste it natively.
    let png_bytes = match encode_rgba_to_png(width, height, rgba) {
        Ok(b) => b,
        Err(e) => {
            log::warn!("clipboard: png encode failed: {e}");
            return;
        }
    };

    // Soft cap — anything over ~8 MB hurts mobile decode latency badly.
    // Future: chunked transfer. For v1 we just refuse and log.
    if png_bytes.len() > 8 * 1024 * 1024 {
        log::warn!(
            "clipboard: image too large ({} bytes), skipping. Future versions will chunk.",
            png_bytes.len()
        );
        return;
    }

    let id = Uuid::new_v4();
    let bytes_b64 = base64::engine::general_purpose::STANDARD_NO_PAD.encode(&png_bytes);
    let preview = format!("(image {}x{})", width, height);

    let s = state.lock().await;

    // Skip if the latest history item is a peer-sent image of the same
    // dimensions — best-effort dedupe so server-side `set_image` doesn't echo.
    if let Ok(items) = s.db.list_history(1) {
        if let Some(top) = items.first() {
            if top.source_peer.is_some()
                && top.content_type == "image/png"
                && top.preview == preview
            {
                return;
            }
        }
    }

    let item = HistoryItem {
        id: id.to_string(),
        content_type: "image/png".into(),
        preview: preview.clone(),
        bytes_b64: Some(bytes_b64.clone()),
        source_peer: None,
        created_at: chrono::Utc::now().timestamp(),
        pinned: false,
        // Locally-captured screenshot — kept inline (Rust just encoded
        // the PNG, no file on disk yet) so the UI can render a preview.
        file_path: None,
        filename: None,
        size: Some(png_bytes.len() as i64),
    };
    let _ = s.db.add_history(&item);
    let limit = s.settings.history_limit;
    let days = s.settings.keep_history_days;
    let _ = s.db.prune(limit, days);

    log::info!(
        "clipboard: broadcasting image {}x{} ({} KB)",
        width,
        height,
        png_bytes.len() / 1024
    );

    let _ = s.clip_bus.send(BusEvent::LocalClip {
        id,
        content_type: "image/png".into(),
        bytes_b64,
        filename: None,
    });
}

fn encode_rgba_to_png(width: usize, height: usize, rgba: &[u8]) -> Result<Vec<u8>> {
    let img = image::RgbaImage::from_raw(width as u32, height as u32, rgba.to_vec())
        .ok_or_else(|| anyhow::anyhow!("rgba buffer size mismatch"))?;
    let mut out = Vec::with_capacity(rgba.len() / 4);
    img.write_to(&mut Cursor::new(&mut out), image::ImageFormat::Png)?;
    Ok(out)
}
