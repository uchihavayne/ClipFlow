//! Paired peer record.

use serde::{Deserialize, Serialize};
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Peer {
    pub id: Uuid,
    pub nickname: String,
    pub public_key: String,     // base64 X25519 pubkey
    pub kind: String,           // 'desktop' | 'phone' | 'tablet'
    pub paired_at: i64,
    pub last_seen: Option<i64>,
    pub allow_receive: bool,    // can this peer send clips to us?
    pub allow_send: bool,       // can we send clips to this peer?
}
