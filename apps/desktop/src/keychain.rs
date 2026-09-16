//! Keychain-backed unlock, and the idle lock.
//!
//! Two failure modes are both bad and pull in opposite directions: a passphrase
//! prompt on every launch is the strongest pressure there is toward a weak
//! passphrase, and a vault that never re-locks is a vault left open on an
//! unattended laptop. So the key is stored in the OS keyring — gated by the OS
//! session rather than by nothing — and an idle timer takes it back.
//!
//! **What is stored is the content key, not the passphrase.** A leaked keyring
//! entry then exposes one vault, rather than a secret the user may have reused
//! elsewhere.
//!
//! Linux has no single keychain. Where no Secret Service backend exists — a
//! minimal window manager, a sandbox without the portal — that is a supported
//! state, not an error: the app falls back to prompting every launch and says
//! why. A keychain problem must cost convenience, never access.

use std::time::Duration;

use zeroize::Zeroizing;

use crate::identity::Session;
use crate::keyholder::KeyHolder;
use crate::sync::RwLockExt;

/// Where the content key is kept between launches.
///
/// A trait because the alternative is testing none of the decision logic: the
/// real backend is an external service that may or may not exist on any given
/// machine, and the branches that matter most are the ones taken when it does
/// not.
pub trait SecretStore: Send + Sync {
    /// Whether a backend is reachable at all.
    fn available(&self) -> bool;
    fn store(&self, key: &[u8; 32]) -> Result<(), KeychainError>;
    fn load(&self) -> Result<Option<Zeroizing<[u8; 32]>>, KeychainError>;
    fn delete(&self) -> Result<(), KeychainError>;
}

/// The backend is present but an operation failed.
///
/// There is deliberately no "unavailable" variant: absence of a backend is a
/// supported state answered by `SecretStore::available`, not an error anyone
/// has to handle.
#[derive(Debug, thiserror::Error)]
pub enum KeychainError {
    #[error("the system keychain failed: {0}")]
    Backend(String),
}

/// The real backend, over the Secret Service / portal.
pub struct SystemKeychain {
    service: String,
    account: String,
}

impl SystemKeychain {
    pub fn new(account_id: &str) -> Self {
        Self {
            // Scoped to this application so other applications cannot read it.
            service: "com.remstow.desktop".to_string(),
            account: account_id.to_string(),
        }
    }

    fn entry(&self) -> Result<keyring::Entry, KeychainError> {
        keyring::Entry::new(&self.service, &self.account)
            .map_err(|e| KeychainError::Backend(e.to_string()))
    }
}

impl SecretStore for SystemKeychain {
    fn available(&self) -> bool {
        // Constructing an entry is enough to tell whether a backend answers;
        // no secret is read, so this is safe to call while locked.
        self.entry().is_ok()
    }

    fn store(&self, key: &[u8; 32]) -> Result<(), KeychainError> {
        self.entry()?
            .set_secret(key)
            .map_err(|e| KeychainError::Backend(e.to_string()))
    }

    fn load(&self) -> Result<Option<Zeroizing<[u8; 32]>>, KeychainError> {
        match self.entry()?.get_secret() {
            Ok(bytes) if bytes.len() == 32 => {
                let mut key = Zeroizing::new([0u8; 32]);
                key.copy_from_slice(&bytes);
                Ok(Some(key))
            }
            // A stored value of the wrong length is corrupt rather than absent,
            // but either way the honest response is to prompt.
            Ok(_) => Ok(None),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(KeychainError::Backend(e.to_string())),
        }
    }

    fn delete(&self) -> Result<(), KeychainError> {
        match self.entry()?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(KeychainError::Backend(e.to_string())),
        }
    }
}

/// Why the vault is prompting for a passphrase, so the UI can say so rather than
/// looking broken.
#[derive(Debug, PartialEq, Eq)]
pub enum UnlockRoute {
    /// A key was recovered from the keyring; no prompt needed.
    Automatic,
    /// Prompt, because the user turned keychain unlock off.
    PromptDisabled,
    /// Prompt, because this system has no keychain backend.
    PromptNoBackend,
    /// Prompt, because nothing is stored yet (first run after enabling).
    PromptNothingStored,
    /// Prompt, because reading the keyring failed. Never a hard error: a broken
    /// portal costs convenience, not access.
    PromptBackendError,
}

/// Decide how this launch should unlock.
pub fn route(store: &dyn SecretStore, enabled: bool) -> (UnlockRoute, Option<Zeroizing<[u8; 32]>>) {
    if !enabled {
        return (UnlockRoute::PromptDisabled, None);
    }
    if !store.available() {
        return (UnlockRoute::PromptNoBackend, None);
    }
    match store.load() {
        Ok(Some(key)) => (UnlockRoute::Automatic, Some(key)),
        Ok(None) => (UnlockRoute::PromptNothingStored, None),
        Err(_) => (UnlockRoute::PromptBackendError, None),
    }
}

/// Apply keychain auto-unlock: recover the KEK, open the vault's keyring wrap
/// with it, and record the account in the session.
///
/// The session matters as much as the key — a key with no session is an unlocked
/// but unusable vault, because every scoped command resolves its account there.
///
/// The keyring holds a **key-encryption key**, not the content key, so this has
/// to reach the stored wrap to finish the job. That indirection is deliberate: a
/// leaked keyring entry alone opens nothing without the vault file. It costs one
/// XChaCha20 unwrap, not another Argon2id, so the launch stays instant.
///
/// `unwrap_with` is injected rather than calling the engine here, which keeps
/// this module free of storage and lets the routing be tested without one.
pub async fn apply_auto_unlock<F, Fut>(
    store: &dyn SecretStore,
    enabled: bool,
    keys: &KeyHolder,
    session: &Session,
    account_id: Option<String>,
    unwrap_with: F,
) -> UnlockRoute
where
    F: FnOnce(Zeroizing<[u8; 32]>) -> Fut,
    Fut: std::future::Future<Output = Option<Zeroizing<[u8; 32]>>>,
{
    let (route, kek) = route(store, enabled);
    let Some(kek) = kek else { return route };

    // A stored KEK whose wrap is missing or will not open is a prompt, not an
    // error: the vault is still reachable by its other door.
    let Some(content_key) = unwrap_with(kek).await else {
        return UnlockRoute::PromptBackendError;
    };

    keys.adopt(content_key);
    if let Some(id) = account_id {
        session.set(id);
    }
    route
}

/// Turning the setting off deletes the stored key immediately.
///
/// Not merely "stop reading it": a setting that leaves the key on disk is not
/// the guarantee the user thinks they just switched off.
pub fn disable(store: &dyn SecretStore) -> Result<(), KeychainError> {
    store.delete()
}

/// Locks the vault after a period without interaction.
///
/// Time is supplied by the caller rather than read here, so the expiry rule can
/// be tested without sleeping.
///
/// **`None` means never, and that is a real configuration rather than a
/// disabled feature.** A vault whose only door is the OS keyring re-opens
/// without any secret the user knows, so locking it is not a barrier against
/// anyone sitting at the machine -- it only drops the key from memory, and the
/// next click puts it back. Interrupting that user every fifteen minutes buys
/// nothing and costs them the thing they were reading. Whether a vault has a
/// door worth locking is decided where the vault opens; this type only honours
/// the answer.
pub struct IdleLock {
    timeout: std::sync::RwLock<Option<Duration>>,
    last_activity: std::sync::RwLock<Duration>,
}

impl IdleLock {
    pub fn new(timeout: Option<Duration>, now: Duration) -> Self {
        Self {
            timeout: std::sync::RwLock::new(timeout),
            last_activity: std::sync::RwLock::new(now),
        }
    }

    pub fn touch(&self, now: Duration) {
        *self.last_activity.write_or_recover() = now;
    }

    /// Change the idle period at runtime. `None` stops it expiring at all.
    pub fn set_timeout(&self, timeout: Option<Duration>) {
        *self.timeout.write_or_recover() = timeout;
    }

    pub fn expired(&self, now: Duration) -> bool {
        let Some(timeout) = *self.timeout.read_or_recover() else {
            return false;
        };
        let last = *self.last_activity.read_or_recover();
        now.saturating_sub(last) >= timeout
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    /// Stands in for the OS keyring. The branches worth testing are the ones
    /// taken when the real thing is missing or broken, which cannot be arranged
    /// against a live backend.
    #[derive(Default)]
    struct FakeStore {
        available: bool,
        stored: Mutex<Option<[u8; 32]>>,
        fail: bool,
        deletes: Mutex<usize>,
    }

    impl SecretStore for FakeStore {
        fn available(&self) -> bool {
            self.available
        }
        fn store(&self, key: &[u8; 32]) -> Result<(), KeychainError> {
            if self.fail {
                return Err(KeychainError::Backend("nope".into()));
            }
            *self.stored.lock().unwrap() = Some(*key);
            Ok(())
        }
        fn load(&self) -> Result<Option<Zeroizing<[u8; 32]>>, KeychainError> {
            if self.fail {
                return Err(KeychainError::Backend("nope".into()));
            }
            Ok(self.stored.lock().unwrap().map(Zeroizing::new))
        }
        fn delete(&self) -> Result<(), KeychainError> {
            *self.deletes.lock().unwrap() += 1;
            *self.stored.lock().unwrap() = None;
            Ok(())
        }
    }

    /// The regression guard for the bug the review caught: auto-unlock recovered
    /// the key but never set the session, leaving an unlocked-but-unusable vault
    /// (every scoped command resolves its account from the session). Both must be
    /// set together.
    /// The injected unwrap stands in for opening the stored wrap: it returns a
    /// content key distinct from the KEK, which is the point of the indirection.
    async fn unwraps_to(key: [u8; 32]) -> Option<Zeroizing<[u8; 32]>> {
        Some(Zeroizing::new(key))
    }

    #[tokio::test]
    async fn auto_unlock_sets_both_the_key_and_the_session() {
        let store = FakeStore {
            available: true,
            stored: Mutex::new(Some([9u8; 32])),
            ..Default::default()
        };
        let keys = KeyHolder::new();
        let session = Session::new();

        let route = apply_auto_unlock(&store, true, &keys, &session, Some("ACRN-T".into()), |_| {
            unwraps_to([7u8; 32])
        })
        .await;

        assert_eq!(route, UnlockRoute::Automatic);
        assert!(keys.is_unlocked(), "the key must be adopted");
        assert_eq!(
            session.account_id().as_deref(),
            Some("ACRN-T"),
            "and the session set, or the vault is unlocked but unusable"
        );
    }

    /// When no key is stored, neither the key nor the session is touched.
    #[tokio::test]
    async fn auto_unlock_with_nothing_stored_leaves_the_vault_closed() {
        let store = FakeStore {
            available: true,
            ..Default::default()
        };
        let keys = KeyHolder::new();
        let session = Session::new();

        let route = apply_auto_unlock(&store, true, &keys, &session, Some("ACRN-T".into()), |_| {
            unwraps_to([7u8; 32])
        })
        .await;
        assert_eq!(route, UnlockRoute::PromptNothingStored);
        assert!(!keys.is_unlocked());
        assert!(session.account_id().is_none());
    }

    #[test]
    fn a_stored_key_unlocks_without_a_prompt() {
        let store = FakeStore {
            available: true,
            stored: Mutex::new(Some([7u8; 32])),
            ..Default::default()
        };
        let (route_taken, key) = route(&store, true);
        assert_eq!(route_taken, UnlockRoute::Automatic);
        assert_eq!(*key.unwrap(), [7u8; 32]);
    }

    #[test]
    fn no_backend_falls_back_to_prompting_and_says_why() {
        let store = FakeStore {
            available: false,
            ..Default::default()
        };
        let (route_taken, key) = route(&store, true);
        assert_eq!(route_taken, UnlockRoute::PromptNoBackend);
        assert!(key.is_none());
    }

    /// The failure mode of a broken portal must be inconvenience, never lockout.
    #[test]
    fn a_backend_error_falls_back_to_prompting_rather_than_failing() {
        let store = FakeStore {
            available: true,
            fail: true,
            ..Default::default()
        };
        let (route_taken, key) = route(&store, true);
        assert_eq!(route_taken, UnlockRoute::PromptBackendError);
        assert!(key.is_none());
    }

    #[test]
    fn turning_the_setting_off_never_reads_the_keyring() {
        let store = FakeStore {
            available: true,
            stored: Mutex::new(Some([7u8; 32])),
            ..Default::default()
        };
        let (route_taken, key) = route(&store, false);
        assert_eq!(route_taken, UnlockRoute::PromptDisabled);
        assert!(
            key.is_none(),
            "a disabled keychain must not hand back a key"
        );
    }

    /// Disabling has to remove the stored key, not just stop reading it.
    #[test]
    fn disabling_deletes_the_stored_key() {
        let store = FakeStore {
            available: true,
            stored: Mutex::new(Some([7u8; 32])),
            ..Default::default()
        };
        disable(&store).unwrap();

        assert_eq!(*store.deletes.lock().unwrap(), 1);
        assert!(store.stored.lock().unwrap().is_none());
        let (route_taken, _) = route(&store, true);
        assert_eq!(route_taken, UnlockRoute::PromptNothingStored);
    }

    #[test]
    fn the_idle_timer_expires_only_after_the_timeout_and_activity_resets_it() {
        let start = Duration::from_secs(0);
        let idle = IdleLock::new(Some(Duration::from_secs(300)), start);

        assert!(!idle.expired(Duration::from_secs(299)));
        assert!(idle.expired(Duration::from_secs(300)));

        idle.touch(Duration::from_secs(299));
        assert!(
            !idle.expired(Duration::from_secs(300)),
            "interaction must push the deadline out"
        );
        assert!(idle.expired(Duration::from_secs(599)));
    }

    /// The configuration a keyring-only vault gets. Locking it is not a
    /// barrier -- the next click re-opens it with no secret asked -- so the
    /// timer must never fire, however long the app sits untouched.
    #[test]
    fn a_timeout_of_never_does_not_expire() {
        let idle = IdleLock::new(None, Duration::from_secs(0));

        assert!(!idle.expired(Duration::from_secs(300)));
        assert!(!idle.expired(Duration::from_secs(86_400)));
    }

    /// And it is a setting, not a one-way door: a vault that gains a
    /// passphrase can start locking without restarting the app.
    #[test]
    fn a_timeout_can_be_turned_on_and_off_at_runtime() {
        let idle = IdleLock::new(None, Duration::from_secs(0));
        assert!(!idle.expired(Duration::from_secs(600)));

        idle.set_timeout(Some(Duration::from_secs(300)));
        assert!(idle.expired(Duration::from_secs(600)));

        idle.set_timeout(None);
        assert!(!idle.expired(Duration::from_secs(600)));
    }
}

/// Exercises the real Secret Service backend.
///
/// `#[ignore]` because it depends on the machine: a headless CI runner has no
/// keyring, and a developer's session may prompt. Run it deliberately when
/// touching this file:
///
/// ```sh
/// cargo test -p remstow-desktop -- --ignored --nocapture system_keychain
/// ```
#[cfg(test)]
mod system_backend {
    use super::*;

    #[test]
    #[ignore = "requires a live Secret Service backend"]
    fn system_keychain_round_trips_a_key() {
        let kc = SystemKeychain::new("ACRN-KEYCHAIN-SELFTEST");
        assert!(kc.available(), "no Secret Service backend on this machine");

        let key = [0x5au8; 32];
        kc.store(&key).expect("store");
        let loaded = kc.load().expect("load").expect("a key was stored");
        assert_eq!(*loaded, key);

        kc.delete().expect("delete");
        assert!(
            kc.load().expect("load after delete").is_none(),
            "delete must actually remove the entry"
        );
        // Deleting twice is not an error: disabling the setting should be
        // idempotent rather than failing when nothing is stored.
        kc.delete().expect("second delete is a no-op");
    }
}
