//! Custody of the account content key.
//!
//! This is the reason the desktop app embeds the engine rather than shipping a
//! browser: the key lives here, in Rust, where it can be erased. JavaScript
//! cannot reliably zero a buffer it has held, so the webview is never given key
//! bytes at all — it sends plaintext in and receives plaintext out, and every
//! seal and unseal happens on this side of the IPC boundary.
//!
//! The holder is the only place the key exists. Commands borrow it for the
//! duration of one operation and never copy it out.

use std::sync::RwLock;

use mondview_core::kdf::derive_content_key;
use zeroize::Zeroizing;

/// Why an operation needing the key could not proceed.
#[derive(Debug, PartialEq, Eq)]
pub enum KeyError {
    /// No key is held: the vault is locked. Distinct from a wrong passphrase —
    /// the frontend routes this to the unlock screen rather than showing an
    /// error, matching how the web transport's locked error behaves.
    Locked,
    /// The passphrase could not be turned into a key (bad KDF parameters).
    Derivation(String),
}

impl std::fmt::Display for KeyError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Locked => write!(f, "the vault is locked"),
            Self::Derivation(e) => write!(f, "could not derive the content key: {e}"),
        }
    }
}

impl std::error::Error for KeyError {}

/// Holds the content key for the life of an unlocked session.
///
/// `RwLock` rather than `Mutex`: every crypto operation only reads the key, so
/// concurrent reads and writes across commands should not serialise behind each
/// other. Lock and unlock are the rare writers.
#[derive(Default)]
pub struct KeyHolder {
    key: RwLock<Option<Zeroizing<[u8; 32]>>>,
}

impl KeyHolder {
    pub fn new() -> Self {
        Self::default()
    }

    /// Derive the content key from a passphrase and hold it.
    ///
    /// Deriving here rather than accepting raw bytes is the invariant that makes
    /// the boundary meaningful: there is no path by which the webview can inject
    /// a key, only one by which it can supply a passphrase that this side turns
    /// into one. The web transport accepts raw bytes as a test escape hatch; the
    /// desktop one deliberately offers no equivalent.
    pub fn unlock(
        &self,
        passphrase: &str,
        salt: &[u8],
        t: u32,
        m_kib: u32,
        p: u32,
    ) -> Result<(), KeyError> {
        let derived = derive_content_key(passphrase.as_bytes(), salt, t, m_kib, p)
            .map_err(|e| KeyError::Derivation(format!("{e:?}")))?;
        let mut guard = self.key.write().unwrap_or_else(|e| e.into_inner());
        *guard = Some(Zeroizing::new(*derived));
        Ok(())
    }

    /// Take a key recovered from the OS keyring.
    ///
    /// The only way in besides deriving from a passphrase, and it is reachable
    /// solely from the keychain path — the webview has no command that reaches
    /// it, which is what keeps "the webview cannot inject a key" true.
    pub fn adopt(&self, key: Zeroizing<[u8; 32]>) {
        *self.key.write().unwrap_or_else(|e| e.into_inner()) = Some(key);
    }

    /// Drop the key. Erased on drop by its wrapper, so this is a real state
    /// change rather than a flag.
    pub fn lock(&self) {
        let mut guard = self.key.write().unwrap_or_else(|e| e.into_inner());
        *guard = None;
    }

    pub fn is_unlocked(&self) -> bool {
        self.key.read().unwrap_or_else(|e| e.into_inner()).is_some()
    }

    /// Run `f` with a borrow of the key, or fail if locked.
    ///
    /// The key is passed by reference and never returned, so a caller cannot
    /// accidentally hold it past the operation. Every command that seals or
    /// unseals goes through here.
    pub fn with_key<T>(&self, f: impl FnOnce(&[u8; 32]) -> T) -> Result<T, KeyError> {
        let guard = self.key.read().unwrap_or_else(|e| e.into_inner());
        match guard.as_ref() {
            Some(key) => Ok(f(key)),
            None => Err(KeyError::Locked),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SALT: &[u8] = b"0123456789abcdef";
    // Argon2id at production cost would make these tests slow; the derivation
    // itself is covered in the crypto crate, so the cheapest valid parameters
    // are used here.
    const T: u32 = 1;
    const M: u32 = 8;
    const P: u32 = 1;

    #[test]
    fn a_new_holder_is_locked_and_refuses_the_key() {
        let holder = KeyHolder::new();
        assert!(!holder.is_unlocked());
        assert_eq!(holder.with_key(|_| ()).unwrap_err(), KeyError::Locked);
    }

    #[test]
    fn unlocking_makes_the_key_borrowable_and_locking_takes_it_back() {
        let holder = KeyHolder::new();
        holder.unlock("correct horse", SALT, T, M, P).unwrap();
        assert!(holder.is_unlocked());

        let first_byte = holder.with_key(|k| k[0]).expect("unlocked");

        holder.lock();
        assert!(!holder.is_unlocked());
        assert_eq!(
            holder.with_key(|_| ()).unwrap_err(),
            KeyError::Locked,
            "locking must revoke access, not just flip a flag"
        );

        // Unlocking again with the same passphrase yields the same key, which is
        // what makes a lock/unlock cycle non-destructive.
        holder.unlock("correct horse", SALT, T, M, P).unwrap();
        assert_eq!(holder.with_key(|k| k[0]).unwrap(), first_byte);
    }

    #[test]
    fn a_different_passphrase_derives_a_different_key() {
        let a = KeyHolder::new();
        let b = KeyHolder::new();
        a.unlock("passphrase one", SALT, T, M, P).unwrap();
        b.unlock("passphrase two", SALT, T, M, P).unwrap();

        let ka = a.with_key(|k| *k).unwrap();
        let kb = b.with_key(|k| *k).unwrap();
        assert_ne!(ka, kb);
    }
}
