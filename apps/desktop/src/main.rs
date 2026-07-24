//! mondview desktop — a local-first vault over the shared domain engine.
//!
//! The composition root and the IPC surface. It opens the local vault, runs
//! migrations, builds the engine, and exposes the plaintext commands the
//! webview calls. Every seal and unseal happens on this side; the webview holds
//! plaintext and never key bytes.
//!
//! Mirrors `mondview-cli`'s wiring deliberately: same order, same engine
//! construction, same event-sink adaptation. One recognisable shape for every
//! adapter.

#![forbid(unsafe_code)]

mod commands;
mod identity;
mod keyholder;
mod vault;

use std::path::PathBuf;
use std::sync::Arc;

use mondview_engine::Engine;
use tauri::{Emitter, Manager, State};

use commands::{notes as note_cmds, vault as vault_cmds, CommandError};
use identity::Session;
use keyholder::KeyHolder;

/// Everything the app holds for its lifetime. The engine is the only path to
/// storage — `Engine::db()` no longer exists, so no part of this crate can
/// reach around it.
struct AppState {
    engine: Engine,
    keys: KeyHolder,
    session: Session,
    vault_dir: PathBuf,
}

impl AppState {
    /// The account this process is operating as.
    ///
    /// Resolved from the session, **never** from the caller. A command that
    /// accepted an account id from the webview would let the untrusted side
    /// choose whose data it reads, which is the one thing an adapter must not
    /// allow — the same rule the MCP adapter follows with its bearer.
    fn account(&self) -> Result<String, CommandError> {
        self.session.account_id().ok_or(CommandError::Locked)
    }
}

/// The Tauri event name carrying engine domain events to the webview. Must match
/// the frontend's realtime backend.
const DOMAIN_EVENT: &str = "mondview://event";

/* ─────────────────────────── identity ─────────────────────────── */

/// Whether this vault has an account yet, so the frontend can route to sign-up
/// or unlock without guessing.
#[tauri::command]
fn vault_status(state: State<'_, AppState>) -> serde_json::Value {
    serde_json::json!({
        "hasAccount": identity::stored_account_id(&state.vault_dir).is_some(),
        "isUnlocked": state.keys.is_unlocked(),
    })
}

#[tauri::command]
async fn signup(state: State<'_, AppState>, passphrase: String) -> Result<String, CommandError> {
    identity::signup(
        &state.engine,
        &state.keys,
        &state.session,
        &state.vault_dir,
        &passphrase,
    )
    .await
    .map_err(|e| CommandError::InvalidInput(e.to_string()))
}

#[tauri::command]
async fn unlock(state: State<'_, AppState>, passphrase: String) -> Result<String, CommandError> {
    identity::unlock(
        &state.engine,
        &state.keys,
        &state.session,
        &state.vault_dir,
        &passphrase,
    )
    .await
    .map_err(|e| CommandError::InvalidInput(e.to_string()))
}

#[tauri::command]
fn lock(state: State<'_, AppState>) {
    state.keys.lock();
}

#[tauri::command]
fn is_unlocked(state: State<'_, AppState>) -> bool {
    state.keys.is_unlocked()
}

/* ──────────────────────── note bodies (crypto) ──────────────────────── */

#[tauri::command]
async fn read_body(
    state: State<'_, AppState>,
    note_id: String,
) -> Result<note_cmds::DecryptedSnapshot, CommandError> {
    note_cmds::read_body(&state.engine, &state.keys, &state.account()?, &note_id).await
}

#[tauri::command]
async fn read_composer_body(
    state: State<'_, AppState>,
    note_id: String,
) -> Result<note_cmds::DecryptedSnapshot, CommandError> {
    note_cmds::read_composer_body(&state.engine, &state.keys, &state.account()?, &note_id).await
}

#[tauri::command]
async fn create_note(
    state: State<'_, AppState>,
    input: note_cmds::CreateNoteInput,
) -> Result<String, CommandError> {
    note_cmds::create_note(&state.engine, &state.keys, &state.account()?, input).await
}

#[tauri::command]
async fn patch_body(
    state: State<'_, AppState>,
    note_id: String,
    input: note_cmds::PatchBodyInput,
) -> Result<note_cmds::DecryptedSnapshot, CommandError> {
    note_cmds::patch_body(
        &state.engine,
        &state.keys,
        &state.account()?,
        &note_id,
        input,
    )
    .await
}

/* ────────────────────── pass-through vault reads ────────────────────── */

#[tauri::command]
async fn list_notes(
    state: State<'_, AppState>,
    input: vault_cmds::ListNotesInput,
) -> Result<Vec<vault_cmds::NoteMetadata>, CommandError> {
    vault_cmds::list_notes(&state.engine, &state.account()?, input).await
}

#[tauri::command]
async fn search_notes(
    state: State<'_, AppState>,
    query: String,
    limit: i64,
) -> Result<Vec<vault_cmds::NoteMetadata>, CommandError> {
    vault_cmds::search_notes(&state.engine, &state.account()?, &query, limit).await
}

#[tauri::command]
async fn update_metadata(
    state: State<'_, AppState>,
    note_id: String,
    input: vault_cmds::UpdateMetadataInput,
) -> Result<vault_cmds::NoteMetadata, CommandError> {
    vault_cmds::update_metadata(&state.engine, &state.account()?, &note_id, input).await
}

#[tauri::command]
async fn delete_note(state: State<'_, AppState>, note_id: String) -> Result<bool, CommandError> {
    vault_cmds::delete_note(&state.engine, &state.account()?, &note_id).await
}

#[tauri::command]
async fn restore_note(
    state: State<'_, AppState>,
    note_id: String,
) -> Result<vault_cmds::NoteMetadata, CommandError> {
    vault_cmds::restore_note(&state.engine, &state.account()?, &note_id).await
}

#[tauri::command]
async fn purge_note(state: State<'_, AppState>, note_id: String) -> Result<bool, CommandError> {
    vault_cmds::purge_note(&state.engine, &state.account()?, &note_id).await
}

#[tauri::command]
async fn list_folders(
    state: State<'_, AppState>,
    include_deleted: bool,
) -> Result<Vec<vault_cmds::Folder>, CommandError> {
    vault_cmds::list_folders(&state.engine, &state.account()?, include_deleted).await
}

#[tauri::command]
async fn create_folder(
    state: State<'_, AppState>,
    folder_path: String,
) -> Result<(), CommandError> {
    vault_cmds::create_folder(&state.engine, &state.account()?, &folder_path).await
}

#[tauri::command]
async fn delete_folder(
    state: State<'_, AppState>,
    folder_path: String,
) -> Result<(), CommandError> {
    vault_cmds::delete_folder(&state.engine, &state.account()?, &folder_path).await
}

fn main() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            vault_status,
            signup,
            unlock,
            lock,
            is_unlocked,
            read_body,
            read_composer_body,
            create_note,
            patch_body,
            list_notes,
            search_notes,
            update_metadata,
            delete_note,
            restore_note,
            purge_note,
            list_folders,
            create_folder,
            delete_folder,
        ])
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
            app.manage(AppState {
                engine,
                keys: KeyHolder::new(),
                session: Session::new(),
                vault_dir: dir.clone(),
            });

            println!("mondview vault ready at {}", dir.display());
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("mondview desktop failed to start");
}
