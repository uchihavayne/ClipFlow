//! Application-wide state shared across Tauri commands and background tasks.

use crate::crypto::IdentityKeypair;
use crate::db::Database;
use crate::peer::Peer;
use anyhow::Result;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::Arc;
use tauri::{AppHandle, Manager};   // `Manager` trait gives `app.path()`
use tokio::sync::broadcast;
use uuid::Uuid;

/// Settings persisted to the SQLite `settings` k/v table.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Settings {
    pub auto_paste: bool,            // auto-write peer payloads to OS clipboard
    pub auto_start: bool,            // start with system
    pub history_limit: u32,          // 0 = unlimited
    pub keep_history_days: u32,      // 0 = forever
    pub notify_on_sync: bool,
    pub minimize_to_tray: bool,
    pub theme: String,               // 'auto' | 'light' | 'dark'
    pub language: String,            // 'auto' | 'en' | 'tr' | ...
    pub require_approval: bool,      // peer payloads need user click to paste
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            auto_paste: true,
            auto_start: false,
            history_limit: 200,
            keep_history_days: 30,
            notify_on_sync: true,
            minimize_to_tray: true,
            theme: "auto".into(),
            language: "auto".into(),
            require_approval: false,
        }
    }
}

/// Per-process state. Wrapped in `Arc<Mutex<>>` for the Tauri-managed state.
pub struct AppState {
    pub identity: IdentityKeypair,
    pub db: Database,
    pub peers: HashMap<Uuid, Peer>,
    pub settings: Settings,
    pub server_port: Option<u16>,
    /// Broadcast channel — when the clipboard changes locally OR a peer
    /// sends us a clip, every WebSocket session subscribes to this and
    /// forwards encrypted frames to its peer.
    pub clip_bus: broadcast::Sender<BusEvent>,
    /// Active pairing code + expiry (unix seconds). Empty unless the user
    /// is currently on the "Pair a new device" screen with a QR shown.
    pub pairing_code: Option<String>,
    pub pairing_expires_at: i64,
    /// Pending toasts the desktop UI hasn't picked up yet. Server
    /// pushes ("clipboard write failed", "peer X connected", …);
    /// `pop_pending_toasts` drains it on a 1 s poll from the React side.
    /// Bounded — anything past 32 is the oldest dropped, so a malfunc-
    /// tioning component can't blow up memory.
    pub pending_toasts: Vec<PendingToast>,
    /// Last N WebSocket connection attempts the server saw. The Pair
    /// tab polls this so the user can watch attempts arrive in real
    /// time — invaluable when "the phone says it's connecting but
    /// nothing's happening on the desktop". If this list never grows
    /// while the phone is trying, the phone isn't reaching us at all
    /// (router AP-isolation, wrong port, etc).
    pub ws_attempts: Vec<WsAttempt>,
}

#[derive(Debug, Clone, Serialize)]
pub struct WsAttempt {
    pub at: i64,           // unix seconds
    pub remote: String,    // ip:port
    pub stage: String,     // 'connected' | 'hello-ok' | 'rejected:reason' | 'closed'
}

#[derive(Debug, Clone, Serialize)]
pub struct PendingToast {
    pub kind: String,  // 'ok' | 'warn' | 'err'
    pub message: String,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum BusEvent {
    /// New clip captured locally — broadcast to all paired peers.
    /// `filename` is set when the source is a real file (push to phone
    /// from the desktop UI); `None` for OS-clipboard captures, which
    /// have no concept of a name.
    LocalClip {
        id: Uuid,
        content_type: String,
        bytes_b64: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        filename: Option<String>,
    },
    /// A peer sent us a clip — UI should refresh history.
    PeerClip { from_peer: Uuid, id: Uuid, content_type: String },
    /// Peer connected/disconnected — UI updates the devices list.
    PeerStatus { peer_id: Uuid, connected: bool },
}

// NB: there used to be a `Toast` variant here for audit #18, but it
// conflicted with the `#[serde(tag = "kind")]` tagging since the
// variant also had a `kind` field. We took the cleaner path: toasts
// live in the `pending_toasts` queue on AppState directly, drained by
// the `pop_pending_toasts` Tauri command. No serde collision possible.

impl AppState {
    pub fn new(app: &AppHandle) -> Result<Self> {
        let data_dir = app
            .path()
            .app_local_data_dir()
            .map_err(|e| anyhow::anyhow!("no app data dir: {e}"))?;
        std::fs::create_dir_all(&data_dir)?;

        let db = Database::open(data_dir.join("clipflow.db"))?;
        let identity = IdentityKeypair::load_or_generate(&data_dir)?;
        let settings = db.load_settings().unwrap_or_default();
        let peers = db.load_peers().unwrap_or_default();

        // BUG-FIX (audit #8): 64-slot channel filled up under rapid
        // copy-paste with no subscribers; subsequent .send() returned
        // Err and we discarded it with `let _ = ...` everywhere, so
        // clipboard items were silently dropped from the broadcast
        // queue. 1024 slots covers seconds of frantic copying even
        // with no peer connected; if it still overflows that's a
        // genuinely pathological workload worth logging loudly.
        let (clip_bus, _) = broadcast::channel(1024);

        Ok(Self {
            identity,
            db,
            peers,
            settings,
            server_port: None,
            clip_bus,
            pairing_code: None,
            pairing_expires_at: 0,
            pending_toasts: Vec::new(),
            ws_attempts: Vec::new(),
        })
    }

    /// Append a WS attempt observation; bound the list to 50.
    pub fn record_ws_attempt(&mut self, remote: impl Into<String>, stage: impl Into<String>) {
        self.ws_attempts.push(WsAttempt {
            at: chrono::Utc::now().timestamp(),
            remote: remote.into(),
            stage: stage.into(),
        });
        if self.ws_attempts.len() > 50 {
            let overflow = self.ws_attempts.len() - 50;
            self.ws_attempts.drain(0..overflow);
        }
    }

    /// Push a user-facing message that the desktop UI will pick up on
    /// its next poll. Bounded to 32 entries — older ones get dropped
    /// silently if the UI isn't draining fast enough.
    pub fn push_toast(&mut self, kind: impl Into<String>, message: impl Into<String>) {
        self.pending_toasts.push(PendingToast {
            kind: kind.into(),
            message: message.into(),
            created_at: chrono::Utc::now().timestamp(),
        });
        if self.pending_toasts.len() > 32 {
            let overflow = self.pending_toasts.len() - 32;
            self.pending_toasts.drain(0..overflow);
        }
    }
}

pub type SharedState = Arc<tokio::sync::Mutex<AppState>>;
