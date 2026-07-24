//! mondview desktop — a local-first vault over the shared domain engine.
//!
//! The composition root, and nothing else. It opens the local vault, runs
//! migrations, builds the engine, and hosts the frontend in a webview. The
//! crypto boundary and the IPC command surface arrive in the next spec; until
//! then the engine is constructed and held, but nothing is exposed to the
//! webview.
//!
//! Mirrors `mondview-cli`'s wiring deliberately: same order, same engine
//! construction, same event-sink adaptation. One recognisable shape for every
//! adapter.

#![forbid(unsafe_code)]

mod commands;
mod keyholder;
mod vault;

use std::sync::Arc;

use mondview_engine::Engine;
use tauri::{Emitter, Manager};

/// Everything the app holds for its lifetime. The engine is the only path to
/// storage — `Engine::db()` no longer exists, so no part of this crate can
/// reach around it.
struct DesktopState {
    #[allow(dead_code, reason = "the IPC command layer consumes this in spec 02")]
    engine: Engine,
}

/// The Tauri event name carrying engine domain events to the webview. The
/// realtime seam's desktop backend subscribes to this.
const DOMAIN_EVENT: &str = "mondview://event";

fn main() {
    tauri::Builder::default()
        .setup(|app| {
            let handle = app.handle().clone();

            // The vault directory: the platform data dir unless overridden.
            let platform_dir = handle
                .path()
                .app_data_dir()
                .map_err(|e| vault::VaultError::Directory(e.to_string()))?;
            let dir = vault::vault_dir(&platform_dir);

            // Domain events are forwarded verbatim; the payload is the exact
            // string the engine persisted, so a live listener and a replayed
            // one see identical bytes.
            let emitter = handle.clone();
            let emit = move |_account_id: &str, payload: Arc<String>| {
                let _ = emitter.emit(DOMAIN_EVENT, payload.as_str());
            };

            // Startup is synchronous by design: a window must not appear before
            // the vault is known to be usable.
            let engine = tauri::async_runtime::block_on(vault::open_vault(&dir, emit))?;
            app.manage(DesktopState { engine });

            println!("mondview vault ready at {}", dir.display());
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("mondview desktop failed to start");
}
