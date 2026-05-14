//! Local SQLite database — clipboard history + paired peers + settings.
//! No data ever leaves this file.

use crate::peer::Peer;
use crate::state::Settings;
use anyhow::{Context, Result};
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::Path;
use std::sync::Mutex;
use uuid::Uuid;

pub struct Database {
    conn: Mutex<Connection>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HistoryItem {
    pub id: String,
    pub content_type: String, // 'text/plain', 'image/png', 'application/octet-stream'
    pub preview: String,      // text content OR description for non-text
    /// Inline payload — base64. Set for text + small images that the UI
    /// wants to render directly. For large files we set `file_path`
    /// instead so we don't bloat the SQLite row to multi-megabytes.
    pub bytes_b64: Option<String>,
    pub source_peer: Option<String>, // None = local
    pub created_at: i64,
    pub pinned: bool,
    /// Absolute path on disk for file-typed items (PDF, video, ZIP, …).
    /// Saved under `~/Downloads/ClipFlow/` by the server when a non-text,
    /// non-small-image payload arrives from a peer. `None` for text +
    /// inline-only items.
    pub file_path: Option<String>,
    /// Original filename the sender attached. Lets the UI render a
    /// "report.pdf" row instead of just "(application/pdf)".
    pub filename: Option<String>,
    /// Raw byte count, used to render "23.4 MB" without reading the file.
    pub size: Option<i64>,
}

impl Database {
    pub fn open<P: AsRef<Path>>(path: P) -> Result<Self> {
        let conn = Connection::open(&path).context("open sqlite")?;
        conn.execute_batch(
            r#"
            CREATE TABLE IF NOT EXISTS settings (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS peers (
                id TEXT PRIMARY KEY,
                nickname TEXT NOT NULL,
                public_key TEXT NOT NULL,
                kind TEXT NOT NULL,             -- 'desktop' | 'phone' | 'tablet'
                paired_at INTEGER NOT NULL,
                last_seen INTEGER,
                allow_receive INTEGER DEFAULT 1, -- can this peer paste to us?
                allow_send INTEGER DEFAULT 1     -- can we paste to this peer?
            );
            CREATE TABLE IF NOT EXISTS history (
                id TEXT PRIMARY KEY,
                content_type TEXT NOT NULL,
                preview TEXT NOT NULL,
                bytes_b64 TEXT,
                source_peer TEXT,
                created_at INTEGER NOT NULL,
                pinned INTEGER DEFAULT 0
            );
            CREATE INDEX IF NOT EXISTS idx_history_created ON history(created_at DESC);
            "#,
        )?;
        // Backward-compat: add nullable columns if a previous install
        // shipped without them. SQLite has no `ADD COLUMN IF NOT EXISTS`
        // so we look up the column list and ALTER only when needed.
        let existing: Vec<String> = {
            let mut stmt = conn.prepare("PRAGMA table_info(history)")?;
            let rows = stmt.query_map([], |row| row.get::<_, String>(1))?;
            rows.collect::<Result<Vec<_>, _>>()?
        };
        for (col, ddl) in [
            ("file_path", "ALTER TABLE history ADD COLUMN file_path TEXT"),
            ("filename", "ALTER TABLE history ADD COLUMN filename TEXT"),
            ("size", "ALTER TABLE history ADD COLUMN size INTEGER"),
        ] {
            if !existing.iter().any(|c| c == col) {
                conn.execute(ddl, [])
                    .with_context(|| format!("add column {col}"))?;
            }
        }
        Ok(Self {
            conn: Mutex::new(conn),
        })
    }

    pub fn load_settings(&self) -> Result<Settings> {
        let conn = self.conn.lock().unwrap();
        let mut s = Settings::default();
        let mut stmt = conn.prepare("SELECT key, value FROM settings")?;
        let rows = stmt.query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?;
        for r in rows {
            let (k, v) = r?;
            match k.as_str() {
                "auto_paste" => s.auto_paste = v == "true",
                "auto_start" => s.auto_start = v == "true",
                "history_limit" => s.history_limit = v.parse().unwrap_or(s.history_limit),
                "keep_history_days" => s.keep_history_days = v.parse().unwrap_or(s.keep_history_days),
                "notify_on_sync" => s.notify_on_sync = v == "true",
                "minimize_to_tray" => s.minimize_to_tray = v == "true",
                "theme" => s.theme = v,
                "language" => s.language = v,
                "require_approval" => s.require_approval = v == "true",
                _ => {}
            }
        }
        Ok(s)
    }

    pub fn save_setting(&self, key: &str, value: &str) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO settings (key, value) VALUES (?1, ?2)
             ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            params![key, value],
        )?;
        Ok(())
    }

    pub fn load_peers(&self) -> Result<HashMap<Uuid, Peer>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, nickname, public_key, kind, paired_at, last_seen,
                    allow_receive, allow_send FROM peers",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok(Peer {
                id: Uuid::parse_str(&row.get::<_, String>(0)?).unwrap_or_default(),
                nickname: row.get(1)?,
                public_key: row.get(2)?,
                kind: row.get(3)?,
                paired_at: row.get(4)?,
                last_seen: row.get(5)?,
                allow_receive: row.get::<_, i64>(6)? != 0,
                allow_send: row.get::<_, i64>(7)? != 0,
            })
        })?;
        let mut out = HashMap::new();
        for r in rows {
            let p = r?;
            out.insert(p.id, p);
        }
        Ok(out)
    }

    pub fn save_peer(&self, peer: &Peer) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO peers (id, nickname, public_key, kind, paired_at, last_seen,
                                allow_receive, allow_send)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8)
             ON CONFLICT(id) DO UPDATE SET
                nickname=excluded.nickname,
                public_key=excluded.public_key,
                kind=excluded.kind,
                last_seen=excluded.last_seen,
                allow_receive=excluded.allow_receive,
                allow_send=excluded.allow_send",
            params![
                peer.id.to_string(),
                peer.nickname,
                peer.public_key,
                peer.kind,
                peer.paired_at,
                peer.last_seen,
                peer.allow_receive as i64,
                peer.allow_send as i64,
            ],
        )?;
        Ok(())
    }

    pub fn delete_peer(&self, id: &Uuid) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute("DELETE FROM peers WHERE id = ?1", params![id.to_string()])?;
        Ok(())
    }

    pub fn add_history(&self, item: &HistoryItem) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT OR REPLACE INTO history
              (id, content_type, preview, bytes_b64, source_peer, created_at, pinned,
               file_path, filename, size)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)",
            params![
                item.id,
                item.content_type,
                item.preview,
                item.bytes_b64,
                item.source_peer,
                item.created_at,
                item.pinned as i64,
                item.file_path,
                item.filename,
                item.size,
            ],
        )?;
        Ok(())
    }

    pub fn list_history(&self, limit: u32) -> Result<Vec<HistoryItem>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, content_type, preview, bytes_b64, source_peer, created_at, pinned,
                    file_path, filename, size
             FROM history
             ORDER BY pinned DESC, created_at DESC
             LIMIT ?1",
        )?;
        let rows = stmt.query_map([limit], |row| {
            Ok(HistoryItem {
                id: row.get(0)?,
                content_type: row.get(1)?,
                preview: row.get(2)?,
                bytes_b64: row.get(3)?,
                source_peer: row.get(4)?,
                created_at: row.get(5)?,
                pinned: row.get::<_, i64>(6)? != 0,
                file_path: row.get(7).ok(),
                filename: row.get(8).ok(),
                size: row.get(9).ok(),
            })
        })?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    pub fn pin_history(&self, id: &str, pinned: bool) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE history SET pinned=?1 WHERE id=?2",
            params![pinned as i64, id],
        )?;
        Ok(())
    }

    pub fn clear_history(&self, keep_pinned: bool) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        if keep_pinned {
            conn.execute("DELETE FROM history WHERE pinned = 0", [])?;
        } else {
            conn.execute("DELETE FROM history", [])?;
        }
        Ok(())
    }

    /// Trim history to settings limits — called after every insert.
    pub fn prune(&self, max_count: u32, keep_days: u32) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        if keep_days > 0 {
            let cutoff = chrono::Utc::now().timestamp() - (keep_days as i64) * 86_400;
            conn.execute(
                "DELETE FROM history WHERE pinned = 0 AND created_at < ?1",
                params![cutoff],
            )?;
        }
        if max_count > 0 {
            conn.execute(
                "DELETE FROM history WHERE pinned = 0 AND id NOT IN (
                    SELECT id FROM history WHERE pinned = 0
                    ORDER BY created_at DESC LIMIT ?1
                )",
                params![max_count],
            )?;
        }
        Ok(())
    }
}
