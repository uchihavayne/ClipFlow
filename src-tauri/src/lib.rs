//! ClipFlow — peer-to-peer cross-device clipboard.
//!
//! Architecture:
//!   - HTTP+WebSocket server on a random local port (`server`)
//!     serves the PWA HTML to phones AND handles paired peer transport
//!   - mDNS broadcast so paired devices can auto-rediscover the desktop
//!     when its IP changes (DHCP renew, network switch)
//!   - System clipboard hook reads OS clipboard changes and broadcasts
//!     encrypted payloads to all connected peers
//!   - SQLite history (last 200 items, configurable), encrypted at rest
//!     with a key derived from the desktop's identity keypair
//!   - X25519 ECDH + HKDF + AES-256-GCM for end-to-end encryption
//!     between peers; identity keypair stored in OS keychain
//!
//! Tauri webview frontend (the React app under `src/`) IS the same code as
//! the PWA mobile bundle — Tauri just exposes additional commands the
//! webview can call (system clipboard hooks, tray icon, autostart).

mod clipboard_hook;
mod commands;
mod crypto;
mod db;
mod mdns;
mod peer;
mod server;
mod state;

use state::AppState;
use std::sync::Arc;
use tauri::Manager;
use tokio::sync::Mutex;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    env_logger::init();

    tauri::Builder::default()
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_os::init())
        .plugin(tauri_plugin_dialog::init())
        // Auto-update: checks the configured GitHub Releases endpoint
        // for a newer signed build. The Settings UI lets the user
        // trigger the check manually; the plugin downloads + verifies
        // the .sig against `plugins.updater.pubkey` in tauri.conf.json.
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec!["--minimized"]),
        ))
        .setup(|app| {
            let app_handle = app.handle().clone();
            let state = Arc::new(Mutex::new(AppState::new(&app_handle)?));
            app.manage(state.clone());

            // Spin up the local HTTP+WebSocket server in a background task.
            // The server picks a random free port to avoid clashing with
            // other dev tools the user might run.
            let server_state = state.clone();
            tauri::async_runtime::spawn(async move {
                if let Err(e) = server::start(server_state).await {
                    log::error!("server crashed: {e}");
                }
            });

            // mDNS broadcast — paired phones can rediscover us across DHCP
            // renews without re-scanning a QR code.
            let mdns_state = state.clone();
            tauri::async_runtime::spawn(async move {
                if let Err(e) = mdns::broadcast(mdns_state).await {
                    log::warn!("mdns broadcast disabled: {e}");
                }
            });

            // System clipboard watcher — OS clipboard changes get encrypted
            // and pushed to connected peers in real time.
            let clipboard_state = state.clone();
            tauri::async_runtime::spawn(async move {
                if let Err(e) = clipboard_hook::watch(clipboard_state).await {
                    log::warn!("clipboard hook stopped: {e}");
                }
            });

            // Subscribe to the clip bus and pop a desktop notification
            // every time a peer sends us a clip. Honours the
            // `notify_on_sync` setting so users can shut it up. Without
            // this, files / images arriving while ClipFlow is in the
            // tray are completely silent.
            let notif_state = state.clone();
            let notif_app = app_handle.clone();
            tauri::async_runtime::spawn(async move {
                use tauri_plugin_notification::NotificationExt;
                let mut bus_rx = {
                    let s = notif_state.lock().await;
                    s.clip_bus.subscribe()
                };
                while let Ok(ev) = bus_rx.recv().await {
                    if let state::BusEvent::PeerClip { content_type, .. } = ev {
                        let s = notif_state.lock().await;
                        if !s.settings.notify_on_sync { continue; }
                        let kind_label = if content_type.starts_with("image/") { "image" }
                            else if content_type.starts_with("text/") { "text" }
                            else if content_type.starts_with("video/") { "video" }
                            else if content_type == "application/pdf" { "PDF" }
                            else { "file" };
                        drop(s);
                        let _ = notif_app
                            .notification()
                            .builder()
                            .title("ClipFlow")
                            .body(format!("New {kind_label} received from your device"))
                            .show();
                    }
                }
            });

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::get_local_endpoint,
            commands::get_pairing_payload,
            commands::list_peers,
            commands::rename_peer,
            commands::remove_peer,
            commands::list_history,
            commands::pin_history_item,
            commands::clear_history,
            commands::send_to_peer,
            commands::set_setting,
            commands::get_settings,
            commands::copy_to_clipboard,
            commands::open_path,
            commands::reveal_path,
            commands::read_file_b64,
            commands::save_b64_to_file,
            commands::check_firewall_rule,
            commands::add_firewall_rule,
            commands::probe_local_server,
            commands::save_staged_to_downloads,
            commands::copy_file,
            commands::write_b64_to_path,
            commands::push_file_to_peers,
            commands::push_b64_to_peers,
            commands::pop_pending_toasts,
            commands::get_stats,
            commands::set_autostart,
            commands::is_autostart_enabled,
            commands::get_ws_attempts,
            commands::import_history,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
