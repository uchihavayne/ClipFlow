//! mDNS broadcast — advertise `_clipflow._tcp.local.` so paired phones can
//! rediscover the desktop when its IP changes (DHCP renewal, network switch).
//!
//! TXT record includes:
//!   - `pub`: server's X25519 public key (base64 nopad)
//!   - `name`: machine hostname
//!   - `v`:    protocol version
//!
//! Phones run a one-shot mDNS browse on app launch; the response gives them
//! the new `ws://<ip>:<port>/ws` to connect to without re-pairing.

use crate::state::SharedState;
use anyhow::Result;
use mdns_sd::{ServiceDaemon, ServiceInfo};
use std::collections::HashMap;
use std::time::Duration;

const SERVICE_TYPE: &str = "_clipflow._tcp.local.";

pub async fn broadcast(state: SharedState) -> Result<()> {
    // Wait for the server to have picked a port. Poll briefly — start() runs
    // concurrently so the port may not be set the very first loop iteration.
    let (port, pubkey, hostname) = loop {
        {
            let s = state.lock().await;
            if let Some(p) = s.server_port {
                let host = hostname::get()
                    .ok()
                    .and_then(|h| h.into_string().ok())
                    .unwrap_or_else(|| "clipflow".to_string());
                break (p, s.identity.public_b64(), host);
            }
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    };

    let daemon = ServiceDaemon::new()?;
    let local_ip = local_ip_address::local_ip()?.to_string();

    let mut props: HashMap<String, String> = HashMap::new();
    props.insert("pub".into(), pubkey);
    props.insert("name".into(), hostname.clone());
    props.insert("v".into(), "1".into());

    let host_label = format!("{}.local.", sanitize_label(&hostname));
    let info = ServiceInfo::new(
        SERVICE_TYPE,
        &sanitize_label(&hostname),
        &host_label,
        local_ip.as_str(),
        port,
        Some(props),
    )?;

    daemon.register(info)?;
    log::info!("mdns: announced clipflow on {hostname} @ {local_ip}:{port}");

    // Keep alive — daemon stays registered as long as this task lives.
    // We `forget` the daemon handle so it lives for the program lifetime.
    std::mem::forget(daemon);

    futures_util::future::pending::<()>().await;
    Ok(())
}

/// mDNS labels can't contain spaces or dots. Replace with `-`.
fn sanitize_label(s: &str) -> String {
    s.chars()
        .map(|c| if c.is_alphanumeric() || c == '-' { c } else { '-' })
        .collect()
}

// `hostname` crate would add a dep; we use `gethostname` via std env fallback.
mod hostname {
    use std::ffi::OsString;
    pub fn get() -> std::io::Result<OsString> {
        if let Ok(h) = std::env::var("COMPUTERNAME") {
            return Ok(OsString::from(h));
        }
        if let Ok(h) = std::env::var("HOSTNAME") {
            return Ok(OsString::from(h));
        }
        Ok(OsString::from("clipflow"))
    }
}
