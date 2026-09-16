//! remstow desktop — a local-first vault over the shared domain engine.
//!
//! The composition root and the IPC surface. It opens the local vault, runs
//! migrations, builds the engine, and exposes the plaintext commands the
//! webview calls. Every seal and unseal happens on this side; the webview holds
//! plaintext and never key bytes.
//!
//! Mirrors `remstow-cli`'s wiring deliberately: same order, same engine
//! construction, same event-sink adaptation. One recognisable shape for every
//! adapter.

#![forbid(unsafe_code)]

mod commands;
mod identity;
mod journey;
mod keychain;
mod keyholder;
mod mcp;
mod sync;
mod test_support;
mod vault;
mod watcher;

use std::path::PathBuf;
use std::sync::Arc;

use remstow_db::folder_settings::RuleKind;
use remstow_engine::Engine;
use tauri::{Emitter, Manager, State};

use commands::{
    drafts as draft_cmds, notes as note_cmds, proposals as proposal_cmds, reindex as reindex_cmds,
    relay as relay_cmds, search as search_cmds, trust as trust_cmds, vault as vault_cmds,
    CommandError,
};
use identity::Session;
use keychain::{IdleLock, SecretStore, SystemKeychain, UnlockRoute};
use keyholder::KeyHolder;

/// Default minutes without interaction before the vault locks itself. Forgetting
/// to lock should not be catastrophic. Overridable at startup by
/// `REMSTOW_IDLE_MINUTES` and at runtime by the `set_idle_timeout` command.
const DEFAULT_IDLE_MINUTES: u64 = 15;

/// Read the configured idle timeout: the env override if valid, else the
/// default. Zero or unparseable falls back rather than disabling the lock.
/// The port the local MCP endpoint binds. `0` (the default) takes any free one.
fn configured_mcp_port() -> u16 {
    std::env::var("REMSTOW_MCP_PORT")
        .ok()
        .and_then(|v| v.trim().parse().ok())
        .unwrap_or(0)
}

fn configured_idle_timeout() -> std::time::Duration {
    let minutes = std::env::var("REMSTOW_IDLE_MINUTES")
        .ok()
        .and_then(|v| v.parse::<u64>().ok())
        .filter(|m| *m > 0)
        .unwrap_or(DEFAULT_IDLE_MINUTES);
    std::time::Duration::from_secs(minutes * 60)
}

/// Everything the app holds for its lifetime. The engine is the only path to
/// storage — `Engine::db()` no longer exists, so no part of this crate can
/// reach around it.
struct AppState {
    engine: Engine,
    /// Shared so the background relay sync observes unlocks and locks as
    /// they happen rather than mirroring them.
    keys: std::sync::Arc<KeyHolder>,
    session: Session,
    vault_dir: PathBuf,
    /// Where the markdown lives. Separate from `vault_dir`, which holds the
    /// index and the keys: the notes are the user's and go where they chose.
    notes_root: PathBuf,
    idle: IdleLock,
    /// Where the local MCP endpoint bound, or `None` if it could not start.
    /// A vault the user can read is worth more than one an agent can reach, so
    /// a failure here is reported rather than fatal.
    mcp: Option<mcp::McpEndpoint>,
    /// Monotonic reference for the idle timer. Read against a fixed start rather
    /// than wall-clock time, so a clock change cannot lock or un-lock the vault.
    started: std::time::Instant,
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

    fn elapsed(&self) -> std::time::Duration {
        self.started.elapsed()
    }

    /// The keyring entry for this vault's account, if it has one yet.
    fn keychain(&self) -> Option<SystemKeychain> {
        identity::stored_account_id(&self.vault_dir)
            .as_deref()
            .map(SystemKeychain::new)
    }
}

/// The Tauri event name carrying engine domain events to the webview. Must match
/// the frontend's realtime backend.
const DOMAIN_EVENT: &str = "remstow://event";

/* ─────────────────────────── identity ─────────────────────────── */

/// Preserve what actually went wrong.
///
/// Collapsing every identity failure to `invalid_input` told a user whose disk
/// failed that their passphrase was wrong.
fn identity_error(e: identity::IdentityError) -> CommandError {
    use identity::IdentityError;
    match e {
        IdentityError::WrongPassphrase => CommandError::invalid_input(e.to_string()),
        IdentityError::NoAccount => CommandError::not_found(e.to_string()),
        IdentityError::Storage(_) => CommandError::internal(e.to_string()),
        // The frontend branches on this to fall back to asking for a passphrase.
        IdentityError::NoKeychain => CommandError::invalid_input(e.to_string()),
        // Not a wrong passphrase: this vault only has a keyring door. Kept
        // distinct because it is recoverable — a passphrase can be added to the
        // same content key — and telling the user their passphrase was wrong
        // would send them hunting for one that never existed.
        IdentityError::NoPassphraseDoor => CommandError::not_found(e.to_string()),
    }
}

/// Whether this vault has an account yet, so the frontend can route to sign-up
/// or unlock without guessing.
///
/// `hasPassphrase` is the frontend's half of the locking policy: it decides
/// whether to offer a lock control at all. The same fact decides whether the
/// idle timer runs, via [`identity::locking_is_a_barrier`], so the two cannot
/// disagree about whether this vault is one that can be locked.
#[tauri::command]
async fn vault_status(state: State<'_, AppState>) -> Result<serde_json::Value, CommandError> {
    let stored = identity::stored_account_id(&state.vault_dir);
    let account_id = state.session.account_id().or(stored.clone());
    let has_passphrase = identity::locking_is_a_barrier(&state.engine, account_id.as_deref()).await;
    Ok(serde_json::json!({
        "hasAccount": stored.is_some(),
        "isUnlocked": state.keys.is_unlocked(),
        // The session the frontend should adopt after a webview reload. Identity
        // truth lives in Rust, so the frontend restores from here rather than
        // from browser storage.
        "accountId": account_id,
        "hasPassphrase": has_passphrase,
    }))
}

/// Start the idle clock for a vault that has just opened, and decide whether it
/// should run at all.
///
/// Called from every path that opens a vault, so the policy is applied once per
/// open rather than re-derived on every heartbeat. The clock starts from the
/// moment the vault opened rather than from launch: a slow first unlock would
/// otherwise be instantly expired.
async fn start_idle_clock(state: &AppState, account_id: &str) {
    state.idle.touch(state.elapsed());
    let timeout = if identity::locking_is_a_barrier(&state.engine, Some(account_id)).await {
        Some(configured_idle_timeout())
    } else {
        // Keyring-only: the next click re-opens it with no secret asked, so an
        // idle lock would interrupt the user without protecting anything.
        None
    };
    state.idle.set_timeout(timeout);
}

#[tauri::command]
async fn signup(state: State<'_, AppState>, passphrase: String) -> Result<String, CommandError> {
    let account_id = identity::signup(
        &state.engine,
        &state.keys,
        &state.session,
        &state.vault_dir,
        &passphrase,
    )
    .await
    .map_err(identity_error)?;
    start_idle_clock(&state, &account_id).await;
    // Notes may have appeared in the directory since the app last looked:
    // written by another editor, pulled in by a sync tool, or simply already
    // there the first time this vault was opened. Reported and not fatal, since
    // a stale index still beats refusing to open the vault.
    if let Err(e) = reindex_cmds::reconcile(&state.engine, &state.notes_root, &account_id).await {
        eprintln!("[remstow] could not index the notes directory: {e:?}");
    }
    Ok(account_id)
}

/// Create a vault with no passphrase, protected by the OS keyring.
///
/// The default first run: the app should open like a local app, not interrogate
/// the user. Fails with `invalid_input` when this system has no keyring, which
/// is the frontend's signal to ask for a passphrase instead — a prompt is far
/// better than a vault nothing can reopen.
#[tauri::command]
async fn create_local_vault(state: State<'_, AppState>) -> Result<String, CommandError> {
    // The keyring entry is scoped per account and the account does not exist
    // yet, so availability is probed under a placeholder name; the real entry is
    // written under the minted account id inside `create_keychain_vault`.
    let account_id = identity::create_keychain_vault(
        &state.engine,
        &state.keys,
        &state.session,
        &state.vault_dir,
        SystemKeychain::new,
    )
    .await
    .map_err(identity_error)?;

    start_idle_clock(&state, &account_id).await;
    // Notes may have appeared in the directory since the app last looked:
    // written by another editor, pulled in by a sync tool, or simply already
    // there the first time this vault was opened. Reported and not fatal, since
    // a stale index still beats refusing to open the vault.
    if let Err(e) = reindex_cmds::reconcile(&state.engine, &state.notes_root, &account_id).await {
        eprintln!("[remstow] could not index the notes directory: {e:?}");
    }
    Ok(account_id)
}

#[tauri::command]
async fn unlock(state: State<'_, AppState>, passphrase: String) -> Result<String, CommandError> {
    let account_id = identity::unlock(
        &state.engine,
        &state.keys,
        &state.session,
        &state.vault_dir,
        &passphrase,
    )
    .await
    .map_err(identity_error)?;
    start_idle_clock(&state, &account_id).await;
    // Notes may have appeared in the directory since the app last looked:
    // written by another editor, pulled in by a sync tool, or simply already
    // there the first time this vault was opened. Reported and not fatal, since
    // a stale index still beats refusing to open the vault.
    if let Err(e) = reindex_cmds::reconcile(&state.engine, &state.notes_root, &account_id).await {
        eprintln!("[remstow] could not index the notes directory: {e:?}");
    }
    Ok(account_id)
}

/// Re-read the notes directory and index anything new.
#[tauri::command]
async fn reindex_vault(
    state: State<'_, AppState>,
) -> Result<reindex_cmds::ReindexReport, CommandError> {
    reindex_cmds::reconcile(&state.engine, &state.notes_root, &state.account()?).await
}

/// Where the notes are kept.
///
/// `chosen` is false when this is the fallback rather than a directory the user
/// picked, which is what lets first run offer to point at an existing folder
/// instead of quietly inventing one.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct NotesRoot {
    path: String,
    chosen: bool,
}

/// Open the OS file manager at a note's folder, a folder, or the vault root.
/// Notes are files on the user's disk, so this is a reasonable thing to ask of
/// a notes app; the path is validated against the vault root before anything
/// is spawned.
#[tauri::command]
fn reveal_in_file_manager(
    state: State<'_, AppState>,
    path: Option<String>,
    is_folder: Option<bool>,
) -> Result<(), CommandError> {
    note_cmds::reveal_in_file_manager(
        &state.notes_root,
        path.as_deref(),
        is_folder.unwrap_or(false),
    )
}

#[tauri::command]
fn notes_root(state: State<'_, AppState>) -> NotesRoot {
    NotesRoot {
        path: state.notes_root.display().to_string(),
        chosen: vault::notes_root_is_chosen(&state.vault_dir),
    }
}

/// Choose where the notes are kept.
///
/// Recorded now, in effect on the next launch. Swapping the directory under a
/// running window would mean every open note, the index and the search results
/// all referring to a vault that is no longer the one on screen; a relaunch is
/// a smaller promise and an honest one.
#[tauri::command]
fn set_notes_root(state: State<'_, AppState>, path: String) -> Result<(), CommandError> {
    vault::set_notes_root(&state.vault_dir, std::path::Path::new(&path))
        .map_err(|e| CommandError::invalid_input(e.to_string()))
}

#[tauri::command]
fn lock(state: State<'_, AppState>) {
    state.keys.lock();
}

#[tauri::command]
fn is_unlocked(state: State<'_, AppState>) -> bool {
    state.keys.is_unlocked()
}

/// Store the current key so the next launch opens without a prompt. Called
/// after a successful manual unlock when the setting is on.
#[tauri::command]
fn remember_key(state: State<'_, AppState>) -> Result<(), CommandError> {
    let Some(kc) = state.keychain() else {
        return Err(CommandError::invalid_input("this vault has no account"));
    };
    // A keychain failure must not fail the unlock that already succeeded, so
    // this reports rather than propagates.
    state
        .keys
        .with_key(|key| kc.store(key))?
        .map_err(|e| CommandError::internal(e.to_string()))
}

/// Try the keyring. Returns why a prompt is needed, so the UI can explain
/// itself instead of looking broken on a system with no backend.
#[tauri::command]
async fn try_keychain_unlock(state: State<'_, AppState>, enabled: bool) -> Result<String, ()> {
    let Some(kc) = state.keychain() else {
        return Ok("prompt_nothing_stored".into());
    };
    let account_id = identity::stored_account_id(&state.vault_dir);
    // The keyring holds a KEK; the content key comes from opening the vault's
    // keyring wrap with it.
    let engine = &state.engine;
    let wrap_account = account_id.clone();
    let route = keychain::apply_auto_unlock(
        &kc,
        enabled,
        &state.keys,
        &state.session,
        account_id,
        |kek| async move {
            let id = wrap_account?;
            identity::open_keyring_wrap(engine, &id, kek).await
        },
    )
    .await;
    if state.keys.is_unlocked() {
        if let Some(id) = state.session.account_id() {
            start_idle_clock(&state, &id).await;
        }
    }
    let route = match route {
        UnlockRoute::Automatic => "automatic",
        UnlockRoute::PromptDisabled => "prompt_disabled",
        UnlockRoute::PromptNoBackend => "prompt_no_backend",
        UnlockRoute::PromptNothingStored => "prompt_nothing_stored",
        UnlockRoute::PromptBackendError => "prompt_backend_error",
    }
    .to_string();
    Ok(route)
}

/// Turning the setting off removes the stored key rather than merely ignoring
/// it — otherwise the guarantee the user just switched off is not real.
#[tauri::command]
fn forget_key(state: State<'_, AppState>) -> Result<(), CommandError> {
    match state.keychain() {
        Some(kc) => keychain::disable(&kc).map_err(|e| CommandError::internal(e.to_string())),
        None => Ok(()),
    }
}

/// Set the idle-lock period, in minutes. `null` means never.
///
/// Refused on a vault with no passphrase door. There, locking is not a barrier
/// -- the next click re-opens it from the keyring -- so an idle lock would be
/// an interruption pretending to be a protection, and a setting that offered it
/// would be selling the pretence. The refusal is `invalid_input` rather than a
/// silent no-op so a client cannot show a control it thinks worked.
///
/// Zero is still rejected: "lock immediately" is not a period, and a caller
/// asking for it has almost certainly meant `null`.
#[tauri::command]
async fn set_idle_timeout(
    state: State<'_, AppState>,
    minutes: Option<u64>,
) -> Result<(), CommandError> {
    if minutes == Some(0) {
        return Err(CommandError::invalid_input(
            "the idle timeout must be at least one minute, or null for never",
        ));
    }
    let account_id = state
        .session
        .account_id()
        .or_else(|| identity::stored_account_id(&state.vault_dir));
    if !identity::locking_is_a_barrier(&state.engine, account_id.as_deref()).await {
        return Err(CommandError::invalid_input(
            "this vault has no passphrase, so locking it would not keep anyone out",
        ));
    }
    state
        .idle
        .set_timeout(minutes.map(|m| std::time::Duration::from_secs(m * 60)));
    Ok(())
}

/// Record interaction, and lock if the vault has been idle too long.
///
/// Driven by the frontend rather than a background timer: the webview is where
/// interaction actually happens, and a timer that cannot see it would lock a
/// user mid-sentence.
#[tauri::command]
fn heartbeat(state: State<'_, AppState>, active: bool) -> bool {
    let now = state.elapsed();
    if active {
        state.idle.touch(now);
    } else if state.idle.expired(now) {
        state.keys.lock();
    }
    state.keys.is_unlocked()
}

/* ──────────────────────── note bodies (crypto) ──────────────────────── */

#[tauri::command]
async fn read_body(
    state: State<'_, AppState>,
    note_id: String,
) -> Result<note_cmds::DecryptedSnapshot, CommandError> {
    note_cmds::read_body(
        &state.engine,
        &state.keys,
        &state.notes_root,
        &state.account()?,
        &note_id,
    )
    .await
}

#[tauri::command]
async fn read_composer_body(
    state: State<'_, AppState>,
    note_id: String,
) -> Result<note_cmds::DecryptedSnapshot, CommandError> {
    note_cmds::read_composer_body(
        &state.engine,
        &state.keys,
        &state.notes_root,
        &state.account()?,
        &note_id,
    )
    .await
}

#[tauri::command]
async fn create_note(
    state: State<'_, AppState>,
    input: note_cmds::CreateNoteInput,
) -> Result<vault_cmds::NoteMetadata, CommandError> {
    note_cmds::create_note(
        &state.engine,
        &state.keys,
        &state.notes_root,
        &state.account()?,
        input,
    )
    .await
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
        &state.notes_root,
        &state.account()?,
        &note_id,
        input,
    )
    .await
}

/// Queue a proposal for local review testing. Debug builds only — see
/// `commands::proposals::seed_proposal`.
#[cfg(debug_assertions)]
#[tauri::command]
async fn seed_proposal(state: State<'_, AppState>, body: String) -> Result<String, CommandError> {
    proposal_cmds::seed_proposal(&state.engine, &state.keys, &state.account()?, &body).await
}

/* ────────────────────── pass-through vault reads ────────────────────── */

#[tauri::command]
async fn list_notes(
    state: State<'_, AppState>,
    include_deleted: bool,
) -> Result<Vec<vault_cmds::NoteMetadata>, CommandError> {
    vault_cmds::list_notes(&state.engine, &state.account()?, include_deleted).await
}

#[tauri::command]
async fn search_notes(
    state: State<'_, AppState>,
    query: String,
    limit: i64,
) -> Result<Vec<vault_cmds::NoteMetadata>, CommandError> {
    // Searches bodies as well as metadata. The frontend calls this exactly as
    // the web client calls its own search; the difference is that a local vault
    // holds the key, so the same box reaches inside notes here and cannot there.
    search_cmds::search_everything(
        &state.engine,
        &state.keys,
        &state.notes_root,
        &state.account()?,
        &query,
        limit,
    )
    .await
}

#[tauri::command]
async fn update_metadata(
    state: State<'_, AppState>,
    note_id: String,
    input: vault_cmds::UpdateMetadataInput,
) -> Result<vault_cmds::NoteMetadata, CommandError> {
    vault_cmds::update_metadata(
        &state.engine,
        &state.notes_root,
        &state.account()?,
        &note_id,
        input,
    )
    .await
}

#[tauri::command]
async fn delete_note(state: State<'_, AppState>, note_id: String) -> Result<bool, CommandError> {
    vault_cmds::delete_note(
        &state.engine,
        &state.notes_root,
        &state.account()?,
        &note_id,
    )
    .await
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
) -> Result<vault_cmds::Folder, CommandError> {
    vault_cmds::create_folder(&state.engine, &state.account()?, &folder_path).await
}

#[tauri::command]
async fn delete_folder(
    state: State<'_, AppState>,
    folder_path: String,
) -> Result<(), CommandError> {
    vault_cmds::delete_folder(&state.engine, &state.account()?, &folder_path).await
}

#[tauri::command]
async fn move_folder(
    state: State<'_, AppState>,
    from: String,
    to: String,
) -> Result<vault_cmds::Folder, CommandError> {
    vault_cmds::move_folder(&state.engine, &state.account()?, &from, &to).await
}

#[tauri::command]
async fn restore_folder(
    state: State<'_, AppState>,
    folder_path: String,
) -> Result<vault_cmds::Folder, CommandError> {
    vault_cmds::restore_folder(&state.engine, &state.account()?, &folder_path).await
}

#[tauri::command]
async fn purge_folder(
    state: State<'_, AppState>,
    folder_path: String,
) -> Result<bool, CommandError> {
    vault_cmds::purge_folder(&state.engine, &state.account()?, &folder_path).await
}

#[tauri::command]
async fn create_pairing(
    state: State<'_, AppState>,
    label: String,
    ttl_days: Option<i64>,
) -> Result<trust_cmds::PairingCreated, CommandError> {
    trust_cmds::create_pairing(
        &state.engine,
        &state.keys,
        &state.account()?,
        &label,
        ttl_days,
    )
    .await
}

/// The relay surface. `relay.json` beside the vault's index holds the
/// connection; every command re-reads it, so disabling from another window
/// takes effect immediately.

#[tauri::command]
async fn relay_status(
    state: State<'_, AppState>,
) -> Result<relay_cmds::RelayStatusWire, CommandError> {
    relay_cmds::status(&state.engine, &state.vault_dir, &state.account()?).await
}

/// Point this vault at a relay and register its pairing: the desktop mints
/// the pairing key and wraps the derived shared key under it -- the content
/// key itself never crosses the wire.
#[tauri::command]
async fn relay_provision(
    state: State<'_, AppState>,
    url: String,
    credential: String,
) -> Result<relay_cmds::RelayStatusWire, CommandError> {
    relay_cmds::provision(
        &state.engine,
        &state.keys,
        &state.vault_dir,
        &state.account()?,
        &url,
        &credential,
    )
    .await
}

#[tauri::command]
async fn relay_disable(state: State<'_, AppState>) -> Result<serde_json::Value, CommandError> {
    relay_cmds::disable(&state.vault_dir).await
}

/// Push the shared set. Whole-set, so a retry is safe and un-sharing is
/// expressed by absence.
#[tauri::command]
async fn relay_push(state: State<'_, AppState>) -> Result<serde_json::Value, CommandError> {
    relay_cmds::push(
        &state.engine,
        &state.keys,
        &state.vault_dir,
        &state.account()?,
    )
    .await
}

/// Collect what agents proposed while this machine was off: ingest, then
/// acknowledge what is durably here.
#[tauri::command]
async fn relay_pull(state: State<'_, AppState>) -> Result<serde_json::Value, CommandError> {
    relay_cmds::pull(&state.engine, &state.vault_dir, &state.account()?).await
}

/// Rotate a pairing's bearer without disturbing the pairing.
#[tauri::command]
async fn remint_pairing(
    state: State<'_, AppState>,
    pairing_id: String,
    ttl_days: Option<i64>,
) -> Result<trust_cmds::PairingCreated, CommandError> {
    trust_cmds::remint_pairing(&state.engine, &state.account()?, &pairing_id, ttl_days).await
}

#[tauri::command]
async fn revoke_pairing(
    state: State<'_, AppState>,
    pairing_id: String,
) -> Result<(), CommandError> {
    trust_cmds::revoke_pairing(
        &state.engine,
        &state.vault_dir,
        &state.account()?,
        &pairing_id,
    )
    .await
}

/// Where an agent should point its MCP client, or `None` if the endpoint did
/// not come up.
#[tauri::command]
fn mcp_endpoint(state: State<'_, AppState>) -> Option<String> {
    state.mcp.as_ref().map(|e| e.url())
}

/* ──────────────────────────── review drafts ──────────────────────────── */

#[tauri::command]
fn save_draft(state: State<'_, AppState>, draft: draft_cmds::Draft) -> Result<(), CommandError> {
    // Scoped to the open account: a draft written while signed out has no owner.
    state.account()?;
    draft_cmds::save_draft(&state.keys, &state.vault_dir, &draft)
}

#[tauri::command]
fn load_draft(
    state: State<'_, AppState>,
    proposal_id: String,
) -> Result<Option<draft_cmds::Draft>, CommandError> {
    state.account()?;
    draft_cmds::load_draft(&state.keys, &state.vault_dir, &proposal_id)
}

#[tauri::command]
fn delete_draft(state: State<'_, AppState>, proposal_id: String) -> Result<(), CommandError> {
    state.account()?;
    draft_cmds::delete_draft(&state.vault_dir, &proposal_id)
}

/* ─────────────────────── folder trust + pairings ─────────────────────── */

#[tauri::command]
async fn list_folder_settings(
    state: State<'_, AppState>,
) -> Result<Vec<trust_cmds::FolderSetting>, CommandError> {
    trust_cmds::list_folder_settings(&state.engine, &state.account()?).await
}

/// `kind` is optional on the wire so a frontend that predates per-file rules
/// keeps working: everything it sends is a folder rule, which is what it meant.
#[tauri::command]
async fn upsert_folder_setting(
    state: State<'_, AppState>,
    folder_path: String,
    auto_accept: bool,
    kind: Option<RuleKind>,
) -> Result<trust_cmds::FolderSetting, CommandError> {
    trust_cmds::upsert_folder_setting(
        &state.engine,
        &state.account()?,
        &folder_path,
        auto_accept,
        kind.unwrap_or(RuleKind::Folder),
    )
    .await
}

#[tauri::command]
async fn set_folder_agent_readable(
    state: State<'_, AppState>,
    folder_path: String,
    agent_readable: Option<bool>,
    kind: Option<RuleKind>,
) -> Result<trust_cmds::FolderSetting, CommandError> {
    trust_cmds::set_folder_agent_readable(
        &state.engine,
        &state.account()?,
        &folder_path,
        agent_readable,
        kind.unwrap_or(RuleKind::Folder),
    )
    .await
}

#[tauri::command]
async fn delete_folder_setting(
    state: State<'_, AppState>,
    folder_path: String,
) -> Result<bool, CommandError> {
    trust_cmds::delete_folder_setting(&state.engine, &state.account()?, &folder_path).await
}

#[tauri::command]
async fn get_account(state: State<'_, AppState>) -> Result<trust_cmds::Account, CommandError> {
    trust_cmds::get_account(&state.engine, &state.account()?).await
}

#[tauri::command]
async fn list_pairings(
    state: State<'_, AppState>,
) -> Result<Vec<trust_cmds::McpPairing>, CommandError> {
    trust_cmds::list_pairings(&state.engine, &state.account()?).await
}

/* ──────────────────────────── reviewing ──────────────────────────── */

#[tauri::command]
async fn list_proposals(
    state: State<'_, AppState>,
    status: Option<String>,
) -> Result<Vec<proposal_cmds::ProposalWire>, CommandError> {
    proposal_cmds::list_proposals(&state.engine, &state.account()?, status.as_deref()).await
}

#[tauri::command]
async fn read_proposal_body(
    state: State<'_, AppState>,
    proposal_id: String,
) -> Result<proposal_cmds::ProposalBody, CommandError> {
    proposal_cmds::read_proposal_body(&state.engine, &state.keys, &state.account()?, &proposal_id)
        .await
}

#[tauri::command]
async fn accept_proposal(
    state: State<'_, AppState>,
    proposal_id: String,
    input: proposal_cmds::AcceptInput,
) -> Result<String, CommandError> {
    proposal_cmds::accept_proposal(
        &state.engine,
        &state.keys,
        &state.notes_root,
        &state.account()?,
        &proposal_id,
        input,
    )
    .await
}

#[tauri::command]
async fn reject_proposal(
    state: State<'_, AppState>,
    proposal_id: String,
) -> Result<(), CommandError> {
    proposal_cmds::reject_proposal(&state.engine, &state.account()?, &proposal_id).await
}

#[tauri::command]
async fn dismiss_proposal(
    state: State<'_, AppState>,
    proposal_id: String,
) -> Result<(), CommandError> {
    proposal_cmds::dismiss_proposal(&state.engine, &state.account()?, &proposal_id).await
}

#[tauri::command]
async fn undo_proposal(
    state: State<'_, AppState>,
    proposal_id: String,
) -> Result<(), CommandError> {
    proposal_cmds::undo_proposal(&state.engine, &state.account()?, &proposal_id).await
}

/// The flag an agent client's config uses to launch this binary as an MCP
/// server rather than as the app.
const MCP_STDIO_FLAG: &str = "--mcp-stdio";

fn main() {
    // Launched by an agent, not by the user: bridge stdio to the running app and
    // never build a window. Checked before anything Tauri does, because a second
    // window appearing when an agent starts would be alarming and wrong.
    // Skips the program name: the flag is an argument, never argv[0].
    //
    // The suppression below is deliberate. This selects a mode; it authorises
    // nothing. Whoever controls this process's argv can already run the binary
    // however they like, and the proxy mode is the *less* capable one — it opens
    // no window, and every call it forwards must still present a pairing bearer.
    // nosemgrep: rust.lang.security.args.args
    if std::env::args().skip(1).any(|a| a == MCP_STDIO_FLAG) {
        let dir = match vault::vault_dir_without_handle() {
            Ok(dir) => dir,
            Err(e) => {
                eprintln!("[remstow] could not locate the vault: {e}");
                std::process::exit(1);
            }
        };
        let runtime = match tokio::runtime::Runtime::new() {
            Ok(rt) => rt,
            Err(e) => {
                eprintln!("[remstow] could not start a runtime: {e}");
                std::process::exit(1);
            }
        };
        if let Err(e) = runtime.block_on(mcp::run_stdio_proxy(&dir)) {
            eprintln!("[remstow] mcp stdio proxy: {e}");
            std::process::exit(1);
        }
        return;
    }

    // `generate_handler!` cannot take a cfg-gated entry, so the debug build
    // registers a superset. The release binary genuinely has no seed command.
    #[cfg(debug_assertions)]
    let builder = tauri::Builder::default().invoke_handler(tauri::generate_handler![
        vault_status,
        create_local_vault,
        signup,
        unlock,
        reindex_vault,
        notes_root,
        reveal_in_file_manager,
        set_notes_root,
        lock,
        is_unlocked,
        remember_key,
        try_keychain_unlock,
        forget_key,
        heartbeat,
        set_idle_timeout,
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
        move_folder,
        restore_folder,
        purge_folder,
        list_folder_settings,
        upsert_folder_setting,
        set_folder_agent_readable,
        delete_folder_setting,
        list_pairings,
        get_account,
        save_draft,
        load_draft,
        delete_draft,
        create_pairing,
        remint_pairing,
        revoke_pairing,
        relay_status,
        relay_provision,
        relay_disable,
        relay_push,
        relay_pull,
        mcp_endpoint,
        list_proposals,
        read_proposal_body,
        accept_proposal,
        reject_proposal,
        dismiss_proposal,
        undo_proposal,
        seed_proposal,
    ]);
    #[cfg(not(debug_assertions))]
    let builder = tauri::Builder::default().invoke_handler(tauri::generate_handler![
        vault_status,
        create_local_vault,
        signup,
        unlock,
        reindex_vault,
        notes_root,
        reveal_in_file_manager,
        set_notes_root,
        lock,
        is_unlocked,
        remember_key,
        try_keychain_unlock,
        forget_key,
        heartbeat,
        set_idle_timeout,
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
        move_folder,
        restore_folder,
        purge_folder,
        list_folder_settings,
        upsert_folder_setting,
        set_folder_agent_readable,
        delete_folder_setting,
        list_pairings,
        get_account,
        save_draft,
        load_draft,
        delete_draft,
        create_pairing,
        remint_pairing,
        revoke_pairing,
        relay_status,
        relay_provision,
        relay_disable,
        relay_push,
        relay_pull,
        mcp_endpoint,
        list_proposals,
        read_proposal_body,
        accept_proposal,
        reject_proposal,
        dismiss_proposal,
        undo_proposal,
    ]);

    builder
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

            // The same router the hosted server exposes, over the same engine
            // this window uses, on loopback. An agent's write therefore lands in
            // the review queue already on screen. Port 0 asks the OS for a free
            // one: a fixed port is a thing to squat on, and nothing discovers it
            // yet.
            // Where the markdown lives. Created if absent, and never required
            // to be empty: pointing at a folder that already holds notes is the
            // way in, not an edge case. Computed before the MCP serve, because
            // a loopback auto-accept writes the file as well as the index.
            let notes_root = vault::notes_root(&dir);
            if let Err(e) = std::fs::create_dir_all(&notes_root) {
                eprintln!("[remstow] could not create the notes directory: {e}");
            }

            let mcp = match tauri::async_runtime::block_on(mcp::serve(
                engine.clone(),
                notes_root.clone(),
                configured_mcp_port(),
            )) {
                Ok(endpoint) => {
                    println!("remstow MCP endpoint at {}", endpoint.url());
                    // So a stdio proxy launched later can find the ephemeral port.
                    mcp::publish(&dir, &endpoint);
                    Some(endpoint)
                }
                Err(e) => {
                    eprintln!("[remstow] the local MCP endpoint could not start: {e}");
                    None
                }
            };

            // Live updates: other apps write to these files while remstow is
            // open, and the explorer should say so without waiting for an
            // unlock. Failure is non-fatal — the unlock and manual rescan
            // paths still reconcile.
            watcher::spawn(engine.clone(), dir.clone(), notes_root.clone());

            let keys = std::sync::Arc::new(KeyHolder::new());

            // The relay's background sync: on launch (the wake) and every
            // interval after, push the shared set and pull the queue, so the
            // mirror stays honest without anyone pressing buttons.
            commands::relay::spawn_background_sync(engine.clone(), keys.clone(), dir.clone());

            let boot_engine = engine.clone();
            let started = std::time::Instant::now();
            app.manage(AppState {
                engine,
                mcp,
                keys,
                session: Session::new(),
                vault_dir: dir.clone(),
                notes_root: notes_root.clone(),
                // Never, until a vault opens and `start_idle_clock` decides
                // whether this one has a door worth locking.
                idle: IdleLock::new(None, started.elapsed()),
                started,
            });

            // The keyring open at boot is itself an unlock, and it carries
            // the same obligation: notes may have appeared since the app last
            // looked. Without this, a vault opened from the keyring on launch
            // never checks the directory at all — the unlock-path reconcile
            // is skipped because there is no unlock, and the watcher only
            // fires on changes made while the app is running.
            if let Some(account_id) = identity::stored_account_id(&dir) {
                if let Err(e) = tauri::async_runtime::block_on(reindex_cmds::reconcile(
                    &boot_engine,
                    &notes_root,
                    &account_id,
                )) {
                    eprintln!("[remstow] could not index the notes directory: {e:?}");
                }
            }

            // Live updates: other apps write to these files while remstow is
            // open, and the explorer should say so without waiting for an
            // unlock. Failure is non-fatal — the unlock and manual rescan
            // paths still reconcile.
            println!("remstow vault ready at {}", dir.display());
            println!("remstow notes at {}", notes_root.display());
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("remstow desktop failed to start");
}
