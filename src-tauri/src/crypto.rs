//! End-to-end encryption layer.
//!
//! Each device has a long-lived **X25519 identity keypair** persisted to disk.
//! Pairing exchanges public keys. After pairing, every message is encrypted
//! with **AES-256-GCM** using a key derived from the ECDH shared secret via
//! HKDF-SHA256. Nonce is random 12 bytes prepended to the ciphertext.
//!
//! At rest, the private key is stored in the app's local data dir. We avoid
//! the OS keychain to keep the cross-platform story simple — the file is in
//! the user's profile (already at the same protection level as cookies).
//!
//! Wire format of every encrypted frame:
//!
//!     [12 bytes nonce] [ciphertext+tag]
//!
//! base64-url-encoded for JSON transport.

use aes_gcm::{aead::{Aead, KeyInit}, Aes256Gcm, Nonce};
use anyhow::{Context, Result};
use base64::{engine::general_purpose::STANDARD_NO_PAD, Engine as _};
use hkdf::Hkdf;
use rand::{rngs::OsRng, RngCore};
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use std::path::Path;
use x25519_dalek::{PublicKey, StaticSecret};

const KEY_FILENAME: &str = "identity.key";

#[derive(Clone)]
pub struct IdentityKeypair {
    pub private: StaticSecret,
    pub public: PublicKey,
}

impl IdentityKeypair {
    pub fn load_or_generate(data_dir: &Path) -> Result<Self> {
        let key_path = data_dir.join(KEY_FILENAME);
        if key_path.exists() {
            let bytes = std::fs::read(&key_path).context("read identity.key")?;
            if bytes.len() != 32 {
                anyhow::bail!("identity.key corrupted (wrong length)");
            }
            let mut arr = [0u8; 32];
            arr.copy_from_slice(&bytes);
            let private = StaticSecret::from(arr);
            let public = PublicKey::from(&private);
            Ok(Self { private, public })
        } else {
            let mut arr = [0u8; 32];
            OsRng.fill_bytes(&mut arr);
            let private = StaticSecret::from(arr);
            let public = PublicKey::from(&private);
            std::fs::write(&key_path, private.to_bytes())
                .context("write identity.key")?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = std::fs::set_permissions(&key_path, std::fs::Permissions::from_mode(0o600));
            }
            Ok(Self { private, public })
        }
    }

    pub fn public_b64(&self) -> String {
        STANDARD_NO_PAD.encode(self.public.as_bytes())
    }
}

/// Derive a symmetric AES-256-GCM key from our private key + peer's public key.
/// Uses ECDH followed by HKDF-SHA256 with a domain-separation salt.
pub fn derive_session_key(my_private: &StaticSecret, peer_public_b64: &str) -> Result<[u8; 32]> {
    let peer_bytes = STANDARD_NO_PAD
        .decode(peer_public_b64)
        .context("invalid peer pubkey base64")?;
    if peer_bytes.len() != 32 {
        anyhow::bail!("peer pubkey must be 32 bytes");
    }
    let mut peer_arr = [0u8; 32];
    peer_arr.copy_from_slice(&peer_bytes);
    let peer_pub = PublicKey::from(peer_arr);
    let shared = my_private.diffie_hellman(&peer_pub);

    let hk = Hkdf::<Sha256>::new(Some(b"clipflow-v1"), shared.as_bytes());
    let mut okm = [0u8; 32];
    hk.expand(b"session-key", &mut okm)
        .map_err(|e| anyhow::anyhow!("hkdf expand: {e}"))?;
    Ok(okm)
}

#[derive(Debug, Serialize, Deserialize)]
pub struct EncryptedFrame {
    pub nonce: String,      // 12 random bytes, base64-nopad
    pub ciphertext: String, // AES-GCM ciphertext+tag, base64-nopad
}

pub fn encrypt(key: &[u8; 32], plaintext: &[u8]) -> Result<EncryptedFrame> {
    let cipher = Aes256Gcm::new_from_slice(key)
        .map_err(|e| anyhow::anyhow!("invalid key: {e}"))?;
    let mut nonce_bytes = [0u8; 12];
    OsRng.fill_bytes(&mut nonce_bytes);
    let nonce = Nonce::from_slice(&nonce_bytes);
    let ct = cipher
        .encrypt(nonce, plaintext)
        .map_err(|e| anyhow::anyhow!("encrypt: {e}"))?;
    Ok(EncryptedFrame {
        nonce: STANDARD_NO_PAD.encode(nonce_bytes),
        ciphertext: STANDARD_NO_PAD.encode(ct),
    })
}

pub fn decrypt(key: &[u8; 32], frame: &EncryptedFrame) -> Result<Vec<u8>> {
    let cipher = Aes256Gcm::new_from_slice(key)
        .map_err(|e| anyhow::anyhow!("invalid key: {e}"))?;
    let nonce_bytes = STANDARD_NO_PAD
        .decode(&frame.nonce)
        .context("decode nonce")?;
    if nonce_bytes.len() != 12 {
        anyhow::bail!("nonce must be 12 bytes");
    }
    let ct = STANDARD_NO_PAD
        .decode(&frame.ciphertext)
        .context("decode ciphertext")?;
    let nonce = Nonce::from_slice(&nonce_bytes);
    cipher
        .decrypt(nonce, ct.as_ref())
        .map_err(|e| anyhow::anyhow!("decrypt (auth failed?): {e}"))
}

/// Generate a 6-digit pairing code shown to the user during the pairing flow.
/// Short codes are intentional — they're for proving "same human" between
/// devices, not for security on their own. The full handshake uses the
/// 32-byte X25519 pubkey from the QR payload.
pub fn random_pairing_code() -> String {
    let n = rand::random::<u32>() % 1_000_000;
    format!("{:06}", n)
}
