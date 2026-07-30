//! Local identity: who this vault belongs to, and how it opens.
//!
//! There is no server, so nothing issues an account. The desktop app calls the
//! engine's own `signup` and `login` locally — the same methods the hosted
//! product uses, with the Argon2id running natively instead of in a browser.
//! Nothing here is a new identity model; see the decision record.
//!
//! Two things are stored: the account row (which already holds the passphrase
//! verifier and the KDF parameters, so it *is* the identity store), and a small
//! pointer file naming which account this vault belongs to. The pointer holds no
//! secret — it answers "whose vault is this" on a machine where nobody typed an
//! account number.

use std::path::{Path, PathBuf};
use std::sync::RwLock;

use mondview_core::kdf::compute_passphrase_hash;
use mondview_engine::{Engine, KdfParams, LoginInput, SignupInput};
use serde::{Deserialize, Serialize};

use crate::keyholder::KeyHolder;
use crate::sync::RwLockExt;

/// Names the account this vault belongs to. Not secret: it identifies a row in
/// a database the holder already possesses.
const POINTER_FILENAME: &str = "account.json";

/// OWASP's Argon2id guidance, matching what the web client mints so an account
/// created on either side is intelligible to the other.
const KDF_T: u32 = 2;
const KDF_M_KIB: u32 = 19456;
const KDF_P: u32 = 1;
const SALT_LENGTH_BYTES: usize = 16;

#[derive(Debug, Serialize, Deserialize)]
struct AccountPointer {
    account_id: String,
}

#[derive(Debug, thiserror::Error)]
pub enum IdentityError {
    /// No account yet: this is a fresh vault and needs a passphrase set.
    #[error("this vault has no account yet")]
    NoAccount,
    /// The passphrase did not match the stored verifier.
    #[error("that passphrase does not open this vault")]
    WrongPassphrase,
    /// Storage, or a pointer file that cannot be read or written.
    #[error("{0}")]
    Storage(String),
    /// No OS keyring on this system, so a generated secret could never be
    /// recovered. The caller must ask for a passphrase instead.
    #[error("this system has no keychain, so the vault needs a passphrase")]
    NoKeychain,
}

/// The account this process is operating as, once known.
#[derive(Default)]
pub struct Session {
    account_id: RwLock<Option<String>>,
}

impl Session {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn account_id(&self) -> Option<String> {
        self.account_id.read_or_recover().clone()
    }

    /// Record the authenticated account. Called by signup/unlock, and by the
    /// keychain auto-unlock path — which recovers the key but must also set the
    /// session, or every scoped command would see an unlocked-but-account-less
    /// vault and refuse.
    pub fn set(&self, id: String) {
        *self.account_id.write_or_recover() = Some(id);
    }
}

fn pointer_path(vault_dir: &Path) -> PathBuf {
    vault_dir.join(POINTER_FILENAME)
}

/// The account this vault belongs to, if it has one.
pub fn stored_account_id(vault_dir: &Path) -> Option<String> {
    let raw = std::fs::read_to_string(pointer_path(vault_dir)).ok()?;
    serde_json::from_str::<AccountPointer>(&raw)
        .ok()
        .map(|p| p.account_id)
}

fn fresh_kdf_params() -> KdfParams {
    use base64::Engine as _;
    let mut salt = [0u8; SALT_LENGTH_BYTES];
    getrandom::fill(&mut salt).expect("system randomness");
    KdfParams {
        algorithm: "argon2id".to_string(),
        v: 19,
        t: KDF_T,
        m: KDF_M_KIB,
        p: KDF_P,
        salt: base64::engine::general_purpose::STANDARD.encode(salt),
    }
}

fn salt_bytes(params: &KdfParams) -> Result<Vec<u8>, IdentityError> {
    use base64::Engine as _;
    base64::engine::general_purpose::STANDARD
        .decode(&params.salt)
        .map_err(|_| IdentityError::Storage("the stored KDF salt is malformed".into()))
}

/// Bytes of randomness behind a generated device secret. 32 bytes of CSPRNG
/// output is far beyond anything a passphrase reaches, which is the point: the
/// user never types it, so it can be maximally strong.
const DEVICE_SECRET_BYTES: usize = 32;

/// Placeholder entry name used only to ask whether a keyring backend answers,
/// before an account exists to scope the real entry to.
pub const KEYCHAIN_PROBE_ACCOUNT: &str = "mondview-probe";

/// Mint the secret that protects a keychain-backed vault.
///
/// Base64 of 32 random bytes. It is a passphrase as far as the KDF is concerned
/// — the same `signup`/`unlock` path, the same Argon2id — but the user never
/// sees it, because the OS keyring holds the derived key. That is what makes a
/// local vault open like a local app while still being encrypted at rest.
pub fn generate_device_secret() -> String {
    use base64::Engine as _;
    let mut raw = [0u8; DEVICE_SECRET_BYTES];
    getrandom::fill(&mut raw).expect("system randomness");
    base64::engine::general_purpose::STANDARD.encode(raw)
}

/// Create a vault the OS keyring can reopen, with no passphrase to remember.
///
/// The friction of a passphrase prompt on every launch is the strongest pressure
/// there is toward a weak passphrase, and a local vault should open like a local
/// app. So: generate a strong secret, run the ordinary signup with it, and hand
/// the derived key to the keyring. The vault is still encrypted at rest; what
/// changes is who remembers the secret.
///
/// **Refuses when there is no keyring.** Without a backend nothing could reopen
/// the vault — the generated secret is not written down anywhere — so the caller
/// must fall back to asking for a passphrase. Failing loudly here is the whole
/// safety of the design.
pub async fn create_keychain_vault<S, F>(
    engine: &Engine,
    keys: &KeyHolder,
    session: &Session,
    vault_dir: &Path,
    store_for: F,
) -> Result<String, IdentityError>
where
    S: crate::keychain::SecretStore,
    F: Fn(&str) -> S,
{
    // A keyring entry is scoped to an account, and the account does not exist
    // until signup runs — so availability is probed under a placeholder name and
    // the real entry is opened once the id is minted. `store_for` is what lets a
    // test substitute a fake for both.
    if !store_for(KEYCHAIN_PROBE_ACCOUNT).available() {
        return Err(IdentityError::NoKeychain);
    }

    let secret = generate_device_secret();
    let account_id = signup(engine, keys, session, vault_dir, &secret).await?;

    // Store the derived key, not the secret: a leaked keyring entry then exposes
    // one vault rather than something reusable. If this fails the vault would be
    // unopenable — the generated secret is written down nowhere — so it is fatal
    // rather than best-effort.
    let entry = store_for(&account_id);
    keys.with_key(|key| entry.store(key))
        .map_err(|e| IdentityError::Storage(e.to_string()))?
        .map_err(|e| IdentityError::Storage(e.to_string()))?;

    Ok(account_id)
}

/// Create this vault's account and open it.
///
/// The passphrase produces two independent values from the same Argon2id
/// construction: a verifier stored in the account row, and the content key held
/// only in memory. They are domain-separated, so the stored verifier gives no
/// shortcut to the key.
pub async fn signup(
    engine: &Engine,
    keys: &KeyHolder,
    session: &Session,
    vault_dir: &Path,
    passphrase: &str,
) -> Result<String, IdentityError> {
    let params = fresh_kdf_params();
    let salt = salt_bytes(&params)?;

    let passphrase_hash =
        compute_passphrase_hash(passphrase.as_bytes(), &salt, params.t, params.m, params.p)
            .map_err(|e| IdentityError::Storage(format!("{e:?}")))?;

    let (account, _session_row) = engine
        .signup(
            SignupInput {
                passphrase_hash,
                kdf_params: params.clone(),
            },
            None,
        )
        .await
        .map_err(|e| IdentityError::Storage(e.to_string()))?;

    // Written only after the account exists, so a failed signup leaves no
    // pointer to an account that was never created.
    let pointer = serde_json::to_string(&AccountPointer {
        account_id: account.account_id.clone(),
    })
    .map_err(|e| IdentityError::Storage(e.to_string()))?;
    std::fs::write(pointer_path(vault_dir), pointer)
        .map_err(|e| IdentityError::Storage(e.to_string()))?;

    keys.unlock(passphrase, &salt, params.t, params.m, params.p)
        .map_err(|e| IdentityError::Storage(e.to_string()))?;
    session.set(account.account_id.clone());
    Ok(account.account_id)
}

/// Open an existing vault.
///
/// Verification is against the stored passphrase hash, **not** by decrypting a
/// note: a vault whose first note has not been written yet still has to open,
/// and that is the state every new user is in immediately after signup.
pub async fn unlock(
    engine: &Engine,
    keys: &KeyHolder,
    session: &Session,
    vault_dir: &Path,
    passphrase: &str,
) -> Result<String, IdentityError> {
    let account_id = stored_account_id(vault_dir).ok_or(IdentityError::NoAccount)?;

    let account = engine
        .get_account(&account_id)
        .await
        .map_err(|e| IdentityError::Storage(e.to_string()))?
        .ok_or(IdentityError::NoAccount)?;

    let params: KdfParams = serde_json::from_str(&account.kdf_params)
        .map_err(|_| IdentityError::Storage("the stored KDF parameters are malformed".into()))?;
    let salt = salt_bytes(&params)?;

    let passphrase_hash =
        compute_passphrase_hash(passphrase.as_bytes(), &salt, params.t, params.m, params.p)
            .map_err(|e| IdentityError::Storage(format!("{e:?}")))?;

    engine
        .login(
            LoginInput {
                account_id: account_id.clone(),
                passphrase_hash,
                remember: true,
            },
            None,
        )
        .await
        .map_err(|_| IdentityError::WrongPassphrase)?;

    keys.unlock(passphrase, &salt, params.t, params.m, params.p)
        .map_err(|e| IdentityError::Storage(e.to_string()))?;
    session.set(account_id.clone());
    Ok(account_id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use mondview_db::pool::test_pool;

    async fn fixture() -> (Engine, KeyHolder, Session, tempfile::TempDir) {
        (
            Engine::without_sink(test_pool().await),
            KeyHolder::new(),
            Session::new(),
            tempfile::tempdir().expect("temp dir"),
        )
    }

    /// What a fake keyring recorded: which account entry, and the key written.
    type StoredEntry = std::sync::Arc<std::sync::Mutex<Option<(String, [u8; 32])>>>;

    /// Stands in for the OS keyring, and records what was written.
    #[derive(Clone, Default)]
    struct FakeStore {
        available: bool,
        stored: StoredEntry,
        account: String,
    }

    impl crate::keychain::SecretStore for FakeStore {
        fn available(&self) -> bool {
            self.available
        }
        fn store(&self, key: &[u8; 32]) -> Result<(), crate::keychain::KeychainError> {
            *self.stored.lock().unwrap() = Some((self.account.clone(), *key));
            Ok(())
        }
        fn load(
            &self,
        ) -> Result<Option<zeroize::Zeroizing<[u8; 32]>>, crate::keychain::KeychainError> {
            Ok(self
                .stored
                .lock()
                .unwrap()
                .as_ref()
                .map(|(_, k)| zeroize::Zeroizing::new(*k)))
        }
        fn delete(&self) -> Result<(), crate::keychain::KeychainError> {
            *self.stored.lock().unwrap() = None;
            Ok(())
        }
    }

    /// The default first run: no passphrase is asked for, and the vault still
    /// ends up encrypted with its key in the keyring.
    #[tokio::test]
    async fn a_keychain_vault_opens_with_no_passphrase_and_stores_its_key() {
        let (engine, keys, session, dir) = fixture().await;
        let shared = std::sync::Arc::new(std::sync::Mutex::new(None));
        let store_for = |account: &str| FakeStore {
            available: true,
            stored: shared.clone(),
            account: account.to_string(),
        };

        let account_id = create_keychain_vault(&engine, &keys, &session, dir.path(), store_for)
            .await
            .expect("a keychain vault needs no passphrase");

        assert!(keys.is_unlocked(), "the vault is open straight away");
        assert_eq!(session.account_id().as_deref(), Some(account_id.as_str()));

        // The key is stored under the real account id, not the probe placeholder.
        let stored = shared.lock().unwrap().clone().expect("a key was stored");
        assert_eq!(stored.0, account_id);
        assert_eq!(stored.1, keys.with_key(|k| *k).unwrap());
    }

    /// Without a keyring the generated secret exists nowhere else, so creating
    /// such a vault would make it permanently unopenable. Refusing is what sends
    /// the caller to ask for a passphrase instead.
    #[tokio::test]
    async fn a_keychain_vault_is_refused_when_no_keyring_exists() {
        let (engine, keys, session, dir) = fixture().await;
        let store_for = |account: &str| FakeStore {
            available: false,
            stored: std::sync::Arc::new(std::sync::Mutex::new(None)),
            account: account.to_string(),
        };

        let err = create_keychain_vault(&engine, &keys, &session, dir.path(), store_for)
            .await
            .expect_err("no keyring means no recoverable secret");
        assert!(matches!(err, IdentityError::NoKeychain));

        // And nothing was half-created.
        assert!(!keys.is_unlocked());
        assert!(stored_account_id(dir.path()).is_none());
    }

    /// Two vaults must not share a secret.
    #[test]
    fn generated_device_secrets_are_unique() {
        assert_ne!(generate_device_secret(), generate_device_secret());
    }

    #[tokio::test]
    async fn a_fresh_vault_has_no_account_and_cannot_be_unlocked() {
        let (engine, keys, session, dir) = fixture().await;
        assert!(stored_account_id(dir.path()).is_none());

        let err = unlock(&engine, &keys, &session, dir.path(), "anything")
            .await
            .unwrap_err();
        assert!(matches!(err, IdentityError::NoAccount));
        assert!(!keys.is_unlocked());
    }

    /// The case snapshot-based verification could never handle: a vault with an
    /// account but not a single note yet. This is where every new user starts.
    #[tokio::test]
    async fn signup_then_unlock_works_on_a_vault_with_no_notes() {
        let (engine, keys, session, dir) = fixture().await;

        let created = signup(&engine, &keys, &session, dir.path(), "correct horse")
            .await
            .unwrap();
        assert!(keys.is_unlocked());
        assert_eq!(session.account_id().as_deref(), Some(created.as_str()));

        keys.lock();
        let opened = unlock(&engine, &keys, &session, dir.path(), "correct horse")
            .await
            .unwrap();
        assert_eq!(opened, created);
        assert!(keys.is_unlocked());
    }

    /// The kind of failure has to survive the trip to the webview.
    ///
    /// Every identity error used to collapse to `invalid_input`, which told a
    /// user whose disk had failed that their passphrase was wrong. These are the
    /// three cases the command layer maps.
    #[test]
    fn identity_errors_keep_their_kind() {
        assert!(matches!(
            crate::identity_error(IdentityError::WrongPassphrase),
            crate::commands::CommandError::InvalidInput { .. }
        ));
        assert!(matches!(
            crate::identity_error(IdentityError::NoAccount),
            crate::commands::CommandError::NotFound { .. }
        ));
        assert!(matches!(
            crate::identity_error(IdentityError::Storage("disk on fire".into())),
            crate::commands::CommandError::Internal { .. }
        ));
    }

    #[tokio::test]
    async fn a_wrong_passphrase_is_refused_and_leaves_the_vault_locked() {
        let (engine, keys, session, dir) = fixture().await;
        signup(&engine, &keys, &session, dir.path(), "correct horse")
            .await
            .unwrap();
        keys.lock();

        let err = unlock(&engine, &keys, &session, dir.path(), "wrong horse")
            .await
            .unwrap_err();
        assert!(matches!(err, IdentityError::WrongPassphrase));
        assert!(
            !keys.is_unlocked(),
            "a refused unlock must not leave a key behind"
        );
    }

    /// Two vaults with the same passphrase must not share a key: the salt is
    /// per-account, so the derivation cannot collapse across vaults.
    #[tokio::test]
    async fn the_same_passphrase_in_two_vaults_derives_different_keys() {
        let (engine_a, keys_a, session_a, dir_a) = fixture().await;
        let (engine_b, keys_b, session_b, dir_b) = fixture().await;

        signup(&engine_a, &keys_a, &session_a, dir_a.path(), "same words")
            .await
            .unwrap();
        signup(&engine_b, &keys_b, &session_b, dir_b.path(), "same words")
            .await
            .unwrap();

        let ka = keys_a.with_key(|k| *k).unwrap();
        let kb = keys_b.with_key(|k| *k).unwrap();
        assert_ne!(ka, kb);
    }
}
