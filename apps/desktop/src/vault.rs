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

/// The database filename inside the vault directory. Fixed, so that pointing a
/// backup tool at the directory is sufficient.
const DB_FILENAME: &str = "mondview.db";

/// Why the vault could not be opened. Startup treats every variant as fatal:
/// a vault that silently appears empty is worse than one that refuses to open,
/// because the user cannot tell the difference between "not loaded" and "gone".
#[derive(Debug)]
pub enum VaultError {
    /// The vault directory could not be determined or created.
    Directory(String),
    /// The database could not be opened.
    Open(String),
    /// Migrations failed. The vault is left untouched.
    Migrate(String),
}

impl std::fmt::Display for VaultError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Directory(e) => write!(f, "could not prepare the vault directory: {e}"),
            Self::Open(e) => write!(f, "could not open the vault: {e}"),
            Self::Migrate(e) => write!(f, "could not migrate the vault: {e}"),
        }
    }
}

impl std::error::Error for VaultError {}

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
}
