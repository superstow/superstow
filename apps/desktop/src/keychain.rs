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
#[derive(Debug)]
pub enum KeychainError {
    Backend(String),
}

impl std::fmt::Display for KeychainError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let Self::Backend(e) = self;
        write!(f, "the system keychain failed: {e}")
    }
}

impl std::error::Error for KeychainError {}

/// The real backend, over the Secret Service / portal.
pub struct SystemKeychain {
    service: String,
    account: String,
}

impl SystemKeychain {
    pub fn new(account_id: &str) -> Self {
        Self {
            // Scoped to this application so other applications cannot read it.
            service: "com.mondview.desktop".to_string(),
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
pub struct IdleLock {
    timeout: Duration,
    last_activity: std::sync::RwLock<Duration>,
}

impl IdleLock {
    pub fn new(timeout: Duration, now: Duration) -> Self {
        Self {
            timeout,
            last_activity: std::sync::RwLock::new(now),
        }
    }

    pub fn touch(&self, now: Duration) {
        *self
            .last_activity
            .write()
            .unwrap_or_else(|e| e.into_inner()) = now;
    }

    pub fn expired(&self, now: Duration) -> bool {
        let last = *self.last_activity.read().unwrap_or_else(|e| e.into_inner());
        now.saturating_sub(last) >= self.timeout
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
        let idle = IdleLock::new(Duration::from_secs(300), start);

        assert!(!idle.expired(Duration::from_secs(299)));
        assert!(idle.expired(Duration::from_secs(300)));

        idle.touch(Duration::from_secs(299));
        assert!(
            !idle.expired(Duration::from_secs(300)),
            "interaction must push the deadline out"
        );
        assert!(idle.expired(Duration::from_secs(599)));
    }
}

/// Exercises the real Secret Service backend.
///
/// `#[ignore]` because it depends on the machine: a headless CI runner has no
/// keyring, and a developer's session may prompt. Run it deliberately when
/// touching this file:
///
/// ```sh
/// cargo test -p mondview-desktop -- --ignored --nocapture system_keychain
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
