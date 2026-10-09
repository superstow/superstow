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

use remstow_core::kdf::{compute_passphrase_hash, derive_kek};
use remstow_core::{ad_for_key_wrap, decrypt_envelope, encrypt_envelope};
use remstow_db::key_wraps::WrapMethod;
use remstow_engine::{Engine, KdfParams, LoginInput, SignupInput};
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
    /// A keyring-only vault, asked to open with a passphrase it never had.
    /// Recoverable by design — a passphrase door can be added to the same
    /// content key — so it is worth distinguishing from a wrong passphrase.
    #[error("this vault has no passphrase set")]
    NoPassphraseDoor,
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
pub const KEYCHAIN_PROBE_ACCOUNT: &str = "remstow-probe";

/// Mint the secret that protects a keychain-backed vault.
///
/// Base64 of 32 random bytes. It is a passphrase as far as the KDF is concerned
/// — the same `signup`/`unlock` path, the same Argon2id — but the user never
/// sees it, because the OS keyring holds the derived key. That is what makes a
/// local vault open like a local app: the secret exists so the vault's doors
/// can be reopened, not to encrypt the notes, which are files on disk.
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
/// the derived key to the keyring. The notes are plaintext files either way —
/// what the keyring holds is the key that would seal them off this machine, and
/// who remembers it.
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

    // The keyring holds a **key-encryption key**, not the content key, and the
    // wrap it opens lives in the vault database. So a leaked keyring entry on
    // its own is useless: an attacker needs the vault file too. Holding the
    // content key directly would have made the entry sufficient by itself.
    //
    // It costs one XChaCha20 unwrap at launch — not another Argon2id — so the
    // frictionless first run stays instant.
    let mut keyring_kek = zeroize::Zeroizing::new([0u8; 32]);
    getrandom::fill(keyring_kek.as_mut_slice())
        .map_err(|e| IdentityError::Storage(format!("could not generate a keyring key: {e}")))?;

    let wrapped = keys
        .with_key(|content_key| {
            encrypt_envelope(content_key, &keyring_kek, &ad_for_key_wrap(&account_id))
        })
        .map_err(|e| IdentityError::Storage(e.to_string()))?
        .map_err(|e| IdentityError::Storage(format!("{e:?}")))?;

    engine
        .upsert_key_wrap(&account_id, WrapMethod::Keyring, &wrapped, "{}")
        .await
        .map_err(|e| IdentityError::Storage(e.to_string()))?;

    // Fatal rather than best-effort: without this entry the wrap above cannot be
    // opened, and the vault would be unreachable.
    let entry = store_for(&account_id);
    entry
        .store(&keyring_kek)
        .map_err(|e| IdentityError::Storage(e.to_string()))?;

    // The passphrase door signup created is openable only by a generated secret
    // that is written down nowhere, so it is dead weight. Removed *after* the
    // keyring door exists, which is exactly the case the last-door rule guards.
    engine
        .delete_key_wrap(&account_id, WrapMethod::Passphrase)
        .await
        .map_err(|e| IdentityError::Storage(e.to_string()))?;

    Ok(account_id)
}

/// Create this vault's account and open it.
///
/// The passphrase produces two independent values from the same Argon2id
/// construction: a verifier stored in the account row, and the content key held
/// only in memory. They are domain-separated, so the stored verifier gives no
/// shortcut to the key.
/// Seal a freshly generated content key under the KEK for `passphrase`.
///
/// The content key is random and never derived. That is the whole change: a
/// secret opens the vault, it does not *become* the key, so changing the secret
/// re-wraps one blob instead of re-encrypting every note.
fn wrap_content_key(
    account_id: &str,
    content_key: &[u8; 32],
    passphrase: &str,
    params: &KdfParams,
    salt: &[u8],
) -> Result<String, IdentityError> {
    let kek = derive_kek(passphrase.as_bytes(), salt, params.t, params.m, params.p)
        .map_err(|e| IdentityError::Storage(format!("{e:?}")))?;
    encrypt_envelope(content_key, &kek, &ad_for_key_wrap(account_id))
        .map_err(|e| IdentityError::Storage(format!("{e:?}")))
}

/// Recover the content key from a stored wrap.
///
/// A failure here is `WrongPassphrase`, not a storage fault: the overwhelmingly
/// likely cause is a wrong secret, and reporting it as an internal error would
/// send the user looking for a broken vault.
fn unwrap_content_key(
    account_id: &str,
    wrapped: &str,
    passphrase: &str,
    params: &KdfParams,
    salt: &[u8],
) -> Result<zeroize::Zeroizing<[u8; 32]>, IdentityError> {
    let kek = derive_kek(passphrase.as_bytes(), salt, params.t, params.m, params.p)
        .map_err(|e| IdentityError::Storage(format!("{e:?}")))?;
    let plain = decrypt_envelope(wrapped, &kek, &ad_for_key_wrap(account_id))
        .map_err(|_| IdentityError::WrongPassphrase)?;
    let bytes: [u8; 32] = plain
        .as_slice()
        .try_into()
        .map_err(|_| IdentityError::Storage("the stored key wrap is the wrong size".into()))?;
    Ok(zeroize::Zeroizing::new(bytes))
}

/// Open the vault's keyring wrap with a KEK recovered from the OS keyring.
///
/// `None` on any failure — a missing wrap, a KEK that does not open it, a
/// storage fault. The caller turns that into "prompt", because the vault is
/// still reachable by its other door and a broken keyring should cost
/// convenience rather than access.
/// Whether locking this vault is a barrier, rather than a pause.
///
/// The question is not "can it be locked" -- any vault can have its key dropped
/// from memory -- but "does re-opening it cost a secret the user knows". Only a
/// passphrase door does. A keyring-only vault re-opens from the OS on the next
/// click, so locking it stops nobody who is sitting at the machine; it only
/// clears the key from memory.
///
/// One helper rather than a check in each place that cares, because the idle
/// timer and the interface have to agree. An idle lock on a vault whose
/// interface offers no lock control would be inexplicable, and a lock control
/// on a vault that cannot be locked meaningfully is the theatre this exists to
/// avoid.
///
/// A vault with no account yet has no doors, so the answer is `false`.
pub async fn locking_is_a_barrier(engine: &Engine, account_id: Option<&str>) -> bool {
    let Some(account_id) = account_id else {
        return false;
    };
    engine
        .get_key_wrap(account_id, WrapMethod::Passphrase)
        .await
        .map(|wrap| wrap.is_some())
        // A storage error is not a licence to assume a barrier that may not be
        // there. Reporting `false` costs an idle lock; reporting `true` would
        // promise one the vault cannot deliver.
        .unwrap_or(false)
}

pub async fn open_keyring_wrap(
    engine: &Engine,
    account_id: &str,
    kek: zeroize::Zeroizing<[u8; 32]>,
) -> Option<zeroize::Zeroizing<[u8; 32]>> {
    let wrap = engine
        .get_key_wrap(account_id, WrapMethod::Keyring)
        .await
        .ok()??;
    let plain = decrypt_envelope(&wrap.wrapped_key, &kek, &ad_for_key_wrap(account_id)).ok()?;
    let bytes: [u8; 32] = plain.as_slice().try_into().ok()?;
    Some(zeroize::Zeroizing::new(bytes))
}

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

    // The content key is generated, not derived. Everything the vault ever seals
    // uses this; the passphrase only ever opens the wrap around it.
    let mut content_key = zeroize::Zeroizing::new([0u8; 32]);
    getrandom::fill(content_key.as_mut_slice())
        .map_err(|e| IdentityError::Storage(format!("could not generate a content key: {e}")))?;

    let wrapped = wrap_content_key(
        &account.account_id,
        &content_key,
        passphrase,
        &params,
        &salt,
    )?;
    let kdf_json =
        serde_json::to_string(&params).map_err(|e| IdentityError::Storage(e.to_string()))?;
    engine
        .upsert_key_wrap(
            &account.account_id,
            WrapMethod::Passphrase,
            &wrapped,
            &kdf_json,
        )
        .await
        .map_err(|e| IdentityError::Storage(e.to_string()))?;

    keys.adopt(content_key);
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

    // Open the wrap rather than deriving the key. The wrap carries the KDF
    // params that produced its own KEK, which is what lets two doors onto one
    // vault use different costs without the weaker one silently breaking.
    let wrap = engine
        .get_key_wrap(&account_id, WrapMethod::Passphrase)
        .await
        .map_err(|e| IdentityError::Storage(e.to_string()))?
        .ok_or(IdentityError::NoPassphraseDoor)?;
    let wrap_params: KdfParams = serde_json::from_str(&wrap.kdf_params)
        .map_err(|_| IdentityError::Storage("the stored KDF parameters are malformed".into()))?;
    let wrap_salt = salt_bytes(&wrap_params)?;

    let content_key = unwrap_content_key(
        &account_id,
        &wrap.wrapped_key,
        passphrase,
        &wrap_params,
        &wrap_salt,
    )?;

    keys.adopt(content_key);
    session.set(account_id.clone());
    Ok(account_id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::FakeStore;
    use remstow_db::pool::test_pool;

    async fn fixture() -> (Engine, KeyHolder, Session, tempfile::TempDir) {
        (
            Engine::without_sink(test_pool().await),
            KeyHolder::new(),
            Session::new(),
            tempfile::tempdir().expect("temp dir"),
        )
    }

    /// The question the whole lock affordance now hangs on.
    ///
    /// A keyring-only vault re-opens on the next click with no secret asked, so
    /// locking it keeps nobody out. Getting this backwards would either hide a
    /// real barrier from someone who chose a passphrase, or interrupt a keyring
    /// user every fifteen minutes to protect nothing.
    #[tokio::test]
    async fn only_a_passphrase_door_makes_locking_a_barrier() {
        let (engine, keys, session, dir) = fixture().await;
        let shared = std::sync::Arc::new(std::sync::Mutex::new(None));
        let store_for = |account: &str| FakeStore {
            available: true,
            stored: shared.clone(),
            account: account.to_string(),
        };

        let keyring_only = create_keychain_vault(&engine, &keys, &session, dir.path(), store_for)
            .await
            .unwrap();
        assert!(
            !locking_is_a_barrier(&engine, Some(&keyring_only)).await,
            "a keyring vault re-opens without a secret, so locking it is a pause"
        );

        let (engine2, keys2, session2, dir2) = fixture().await;
        let with_passphrase = signup(
            &engine2,
            &keys2,
            &session2,
            dir2.path(),
            "a real passphrase",
        )
        .await
        .unwrap();
        assert!(
            locking_is_a_barrier(&engine2, Some(&with_passphrase)).await,
            "a passphrase vault cannot be re-opened without it"
        );
    }

    /// A vault that does not exist yet has no doors, and must not be treated as
    /// though it had the stronger one.
    #[tokio::test]
    async fn a_vault_with_no_account_is_not_a_barrier() {
        let (engine, _keys, _session, _dir) = fixture().await;
        assert!(!locking_is_a_barrier(&engine, None).await);
        assert!(!locking_is_a_barrier(&engine, Some("ACRN-NOT-A-VAULT")).await);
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

        // Stored under the real account id, not the probe placeholder.
        let stored = shared.lock().unwrap().clone().expect("a key was stored");
        assert_eq!(stored.0, account_id);

        // What the keyring holds is a key-encryption key, NOT the content key.
        // That is the property worth asserting: a leaked keyring entry on its
        // own opens nothing, because the wrap it belongs to lives in the vault.
        let content_key = keys.with_key(|k| *k).unwrap();
        assert_ne!(
            stored.1, content_key,
            "the keyring must not hold the content key itself"
        );

        // And it does open the stored wrap, back to exactly that content key.
        let recovered = open_keyring_wrap(&engine, &account_id, zeroize::Zeroizing::new(stored.1))
            .await
            .expect("the keyring key opens the vault's wrap");
        assert_eq!(*recovered, content_key);

        // The dead passphrase door signup created is gone: its secret was
        // generated and written down nowhere, so leaving it would be a wrap
        // nobody could ever open.
        let doors = engine.list_key_wraps(&account_id).await.unwrap();
        assert_eq!(doors.len(), 1);
        assert_eq!(doors[0].method, remstow_db::key_wraps::WrapMethod::Keyring);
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
    /// The whole point of the change: the content key survives a passphrase
    /// change, so nothing sealed under it has to move.
    #[tokio::test]
    async fn changing_the_passphrase_keeps_the_same_content_key() {
        let (engine, keys, session, dir) = fixture().await;
        let account_id = signup(&engine, &keys, &session, dir.path(), "first passphrase")
            .await
            .unwrap();
        let original = keys.with_key(|k| *k).unwrap();

        // Re-wrap the same content key under a new secret.
        let params = fresh_kdf_params();
        let salt = salt_bytes(&params).unwrap();
        let rewrapped =
            wrap_content_key(&account_id, &original, "second passphrase", &params, &salt).unwrap();
        let kdf_json = serde_json::to_string(&params).unwrap();
        engine
            .upsert_key_wrap(&account_id, WrapMethod::Passphrase, &rewrapped, &kdf_json)
            .await
            .unwrap();

        // Opening with the new secret yields the *same* key, so every existing
        // note is still readable. Under the old design this was impossible.
        let recovered =
            unwrap_content_key(&account_id, &rewrapped, "second passphrase", &params, &salt)
                .unwrap();
        assert_eq!(*recovered, original);
    }

    /// A keyring vault gaining a passphrase door is what unblocks sync: the same
    /// content key, reachable two ways.
    #[tokio::test]
    async fn a_keyring_vault_can_gain_a_passphrase_door() {
        let (engine, keys, session, dir) = fixture().await;
        let shared = std::sync::Arc::new(std::sync::Mutex::new(None));
        let store_for = |account: &str| FakeStore {
            available: true,
            stored: shared.clone(),
            account: account.to_string(),
        };
        let account_id = create_keychain_vault(&engine, &keys, &session, dir.path(), store_for)
            .await
            .unwrap();
        let content_key = keys.with_key(|k| *k).unwrap();

        let params = fresh_kdf_params();
        let salt = salt_bytes(&params).unwrap();
        let wrapped = wrap_content_key(
            &account_id,
            &content_key,
            "a chosen passphrase",
            &params,
            &salt,
        )
        .unwrap();
        engine
            .upsert_key_wrap(
                &account_id,
                WrapMethod::Passphrase,
                &wrapped,
                &serde_json::to_string(&params).unwrap(),
            )
            .await
            .unwrap();

        assert_eq!(engine.list_key_wraps(&account_id).await.unwrap().len(), 2);
        let via_passphrase =
            unwrap_content_key(&account_id, &wrapped, "a chosen passphrase", &params, &salt)
                .unwrap();
        assert_eq!(
            *via_passphrase, content_key,
            "both doors must open onto one content key"
        );
    }

    #[tokio::test]
    async fn a_wrong_passphrase_does_not_open_the_wrap() {
        let (engine, keys, session, dir) = fixture().await;
        let account_id = signup(&engine, &keys, &session, dir.path(), "the real one")
            .await
            .unwrap();
        let wrap = engine
            .get_key_wrap(&account_id, WrapMethod::Passphrase)
            .await
            .unwrap()
            .unwrap();
        let params: KdfParams = serde_json::from_str(&wrap.kdf_params).unwrap();
        let salt = salt_bytes(&params).unwrap();

        assert!(matches!(
            unwrap_content_key(&account_id, &wrap.wrapped_key, "not it", &params, &salt),
            Err(IdentityError::WrongPassphrase)
        ));
    }

    /// A wrap is bound to its account, so one vault's wrap cannot be replayed
    /// into another's slot even with the right secret.
    #[tokio::test]
    async fn a_wrap_is_bound_to_its_account() {
        let (engine, keys, session, dir) = fixture().await;
        let account_id = signup(&engine, &keys, &session, dir.path(), "a passphrase")
            .await
            .unwrap();
        let wrap = engine
            .get_key_wrap(&account_id, WrapMethod::Passphrase)
            .await
            .unwrap()
            .unwrap();
        let params: KdfParams = serde_json::from_str(&wrap.kdf_params).unwrap();
        let salt = salt_bytes(&params).unwrap();

        assert!(matches!(
            unwrap_content_key(
                "ACRN-SOMEONE-ELSE",
                &wrap.wrapped_key,
                "a passphrase",
                &params,
                &salt
            ),
            Err(IdentityError::WrongPassphrase)
        ));
    }

    /// Signup no longer derives the content key, so two vaults with the same
    /// passphrase must still hold different keys.
    #[tokio::test]
    async fn the_content_key_is_random_not_derived() {
        let (engine_a, keys_a, session_a, dir_a) = fixture().await;
        let (engine_b, keys_b, session_b, dir_b) = fixture().await;
        signup(&engine_a, &keys_a, &session_a, dir_a.path(), "identical")
            .await
            .unwrap();
        signup(&engine_b, &keys_b, &session_b, dir_b.path(), "identical")
            .await
            .unwrap();

        assert_ne!(
            keys_a.with_key(|k| *k).unwrap(),
            keys_b.with_key(|k| *k).unwrap(),
            "a generated key must not be reproducible from the passphrase"
        );
    }
}
