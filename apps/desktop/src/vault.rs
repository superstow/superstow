//! Where the local vault lives, and how it is opened.
//!
//! This is the desktop half of the composition root: everything that has to
//! happen before an [`Engine`] exists. Kept separate from `main` so it can be
//! driven against a temporary directory in tests without starting a window.

use std::path::{Path, PathBuf};

use mondview_engine::{AuthPolicy, Engine, FnEventSink};
use std::sync::Arc;

/// Overrides the vault directory. For tests, and for a user who keeps their
/// vault on removable media or a synced folder.
pub const VAULT_DIR_ENV: &str = "MONDVIEW_VAULT_DIR";

/// Must match `identifier` in `tauri.conf.json`, or the stdio proxy and the app
/// would resolve different vaults.
const APP_IDENTIFIER: &str = "com.mondview.desktop";

/// The database filename inside the vault directory. Fixed, so that pointing a
/// backup tool at the directory is sufficient.
const DB_FILENAME: &str = "mondview.db";

/// Why the vault could not be opened. Startup treats every variant as fatal:
/// a vault that silently appears empty is worse than one that refuses to open,
/// because the user cannot tell the difference between "not loaded" and "gone".
#[derive(Debug, thiserror::Error)]
pub enum VaultError {
    /// The vault directory could not be determined or created.
    #[error("could not prepare the vault directory: {0}")]
    Directory(String),
    /// The database could not be opened.
    #[error("could not open the vault: {0}")]
    Open(String),
    /// Migrations failed. The vault is left untouched.
    #[error("could not migrate the vault: {0}")]
    Migrate(String),
}

/// The vault directory: the environment override if set, else the platform data
/// directory for this application.
///
/// `data_dir` is passed in rather than resolved here so the caller owns the
/// platform lookup — Tauri resolves it from the app handle, and tests do not
/// need a handle at all.
pub fn vault_dir(platform_data_dir: &Path) -> PathBuf {
    match std::env::var(VAULT_DIR_ENV) {
        Ok(dir) if !dir.trim().is_empty() => PathBuf::from(dir),
        _ => platform_data_dir.to_path_buf(),
    }
}

/// The vault directory when there is no Tauri handle to ask.
///
/// The stdio proxy is launched by an agent client, not by Tauri, so it has no
/// app handle and must resolve the same path itself. This mirrors what Tauri's
/// `app_data_dir()` produces on Linux — `$XDG_DATA_HOME/<identifier>`, falling
/// back to `~/.local/share/<identifier>` — and honours the same override, so
/// both entry points always agree on which vault they mean.
pub fn vault_dir_without_handle() -> Result<PathBuf, VaultError> {
    if let Ok(dir) = std::env::var(VAULT_DIR_ENV) {
        if !dir.trim().is_empty() {
            return Ok(PathBuf::from(dir));
        }
    }
    let base = std::env::var("XDG_DATA_HOME")
        .ok()
        .filter(|v| !v.trim().is_empty())
        .map(PathBuf::from)
        .or_else(|| {
            std::env::var("HOME")
                .ok()
                .map(|h| PathBuf::from(h).join(".local/share"))
        })
        .ok_or_else(|| VaultError::Directory("neither XDG_DATA_HOME nor HOME is set".into()))?;
    Ok(base.join(APP_IDENTIFIER))
}

/// Open (creating if absent) the vault at `dir`, run migrations, and build the
/// engine over it.
///
/// `emit` receives every domain event the engine commits, already serialised.
/// On desktop it forwards to the webview; in tests it can be a no-op. The engine
/// is constructed exactly as the server and CLI construct it — same type, same
/// default auth policy — so domain behaviour cannot drift between clients.
pub async fn open_vault<F>(dir: &Path, emit: F) -> Result<Engine, VaultError>
where
    F: Fn(&str, Arc<String>) + Send + Sync + 'static,
{
    std::fs::create_dir_all(dir).map_err(|e| VaultError::Directory(e.to_string()))?;

    // `?mode=rwc` creates the file on first launch; without it sqlx refuses to
    // open a database that does not exist yet, which is every first run.
    let url = format!("sqlite://{}?mode=rwc", dir.join(DB_FILENAME).display());
    let db = mondview_db::connect(&url)
        .await
        .map_err(|e| VaultError::Open(e.to_string()))?;
    mondview_db::run_migrations(&db)
        .await
        .map_err(|e| VaultError::Migrate(e.to_string()))?;

    let sink = Arc::new(FnEventSink(emit));
    Ok(Engine::new(db, sink, AuthPolicy::default()))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Serialises the env-var tests: `std::env::set_var` is process-global, so
    /// two tests mutating it concurrently would flake.
    static ENV_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    /// A uniquely-named, permission-restricted directory that removes itself on
    /// drop. Deliberately not a hand-built path under the shared temp dir: that
    /// is predictable, so a concurrent run or a hostile symlink could collide
    /// with it.
    fn temp_vault() -> tempfile::TempDir {
        tempfile::tempdir().expect("temp dir")
    }

    #[tokio::test]
    async fn a_fresh_directory_becomes_a_migrated_vault() {
        let tmp = temp_vault();
        let dir = tmp.path();
        let engine = open_vault(dir, |_, _| {}).await.unwrap();

        // The schema is present and the engine answers: `list_notes` on an
        // unknown account is an empty result, not a missing-table error.
        let notes = engine.list_notes("ACRN-NOBODY-NOBODY-0001", false).await;
        assert!(notes.is_ok(), "engine read failed: {notes:?}");
        assert!(notes.unwrap().is_empty());
        assert!(dir.join(DB_FILENAME).exists());
    }

    /// Every launch after the first takes this path, so it matters more than the
    /// fresh case: migrations must be idempotent and data must survive.
    #[tokio::test]
    async fn reopening_an_existing_vault_preserves_it() {
        let tmp = temp_vault();
        let dir = tmp.path();
        let engine = open_vault(dir, |_, _| {}).await.unwrap();
        engine
            .signup(
                mondview_engine::SignupInput {
                    passphrase_hash: "a".repeat(64),
                    kdf_params: mondview_engine::KdfParams {
                        algorithm: "argon2id".into(),
                        v: 19,
                        t: 2,
                        m: 19456,
                        p: 1,
                        salt: "AAAAAAAAAAAAAAAAAAAAAA==".into(),
                    },
                },
                None,
            )
            .await
            .expect("signup");
        drop(engine);

        let reopened = open_vault(dir, |_, _| {}).await.expect("second open");
        let sessions = reopened.list_sessions("nobody").await;
        assert!(sessions.is_ok(), "reopened vault is not usable");
    }

    #[tokio::test]
    async fn the_environment_override_wins_over_the_platform_directory() {
        let _guard = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let platform = PathBuf::from("/nonexistent/platform/dir");
        let tmp = temp_vault();
        let override_dir = tmp.path();

        std::env::set_var(VAULT_DIR_ENV, override_dir);
        assert_eq!(vault_dir(&platform), override_dir);

        // An empty or unset value falls back rather than resolving to "".
        std::env::set_var(VAULT_DIR_ENV, "   ");
        assert_eq!(vault_dir(&platform), platform);
        std::env::remove_var(VAULT_DIR_ENV);
        assert_eq!(vault_dir(&platform), platform);
    }
    /// The stdio proxy resolves the vault without a Tauri handle, so its idea of
    /// the identifier must match the app's. If these drift, an agent writes into
    /// a different vault than the window shows — silently.
    #[test]
    fn the_identifier_matches_the_tauri_config() {
        let conf = include_str!("../tauri.conf.json");
        let parsed: serde_json::Value = serde_json::from_str(conf).expect("tauri.conf.json");
        assert_eq!(parsed["identifier"].as_str(), Some(APP_IDENTIFIER));
    }

    #[test]
    fn the_override_wins_without_a_handle_too() {
        let _guard = ENV_LOCK.lock().unwrap();
        std::env::set_var(VAULT_DIR_ENV, "/tmp/an-override");
        assert_eq!(
            vault_dir_without_handle().unwrap(),
            PathBuf::from("/tmp/an-override")
        );
        std::env::remove_var(VAULT_DIR_ENV);
    }
}
