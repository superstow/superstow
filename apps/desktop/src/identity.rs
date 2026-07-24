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

#[derive(Debug)]
pub enum IdentityError {
    /// No account yet: this is a fresh vault and needs a passphrase set.
    NoAccount,
    /// The passphrase did not match the stored verifier.
    WrongPassphrase,
    /// Storage, or a pointer file that cannot be read or written.
    Storage(String),
}

impl std::fmt::Display for IdentityError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::NoAccount => write!(f, "this vault has no account yet"),
            Self::WrongPassphrase => write!(f, "that passphrase does not open this vault"),
            Self::Storage(e) => write!(f, "{e}"),
        }
    }
}

impl std::error::Error for IdentityError {}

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
        self.account_id
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    fn set(&self, id: String) {
        *self.account_id.write().unwrap_or_else(|e| e.into_inner()) = Some(id);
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
