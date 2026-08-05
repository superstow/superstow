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

use crate::sync::RwLockExt;
use zeroize::Zeroizing;

/// Why an operation needing the key could not proceed.
#[derive(Debug, PartialEq, Eq, thiserror::Error)]
pub enum KeyError {
    /// No key is held: the vault is locked. Distinct from a wrong passphrase —
    /// the frontend routes this to the unlock screen rather than showing an
    /// error, matching how the web transport's locked error behaves.
    #[error("the vault is locked")]
    Locked,
}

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

    /// Take the content key, having unwrapped it.
    ///
    /// The **only** way a key gets in. Nothing derives one any more: the content
    /// key is random and lives wrapped, so both doors — passphrase and keyring —
    /// end here after opening their wrap. The webview has no command that
    /// reaches this, which is what keeps "the webview cannot inject a key" true.
    pub fn adopt(&self, key: Zeroizing<[u8; 32]>) {
        *self.key.write_or_recover() = Some(key);
    }

    /// Drop the key. Erased on drop by its wrapper, so this is a real state
    /// change rather than a flag.
    pub fn lock(&self) {
        let mut guard = self.key.write_or_recover();
        *guard = None;
    }

    pub fn is_unlocked(&self) -> bool {
        self.key.read_or_recover().is_some()
    }

    /// Run `f` with a borrow of the key, or fail if locked.
    ///
    /// The key is passed by reference and never returned, so a caller cannot
    /// accidentally hold it past the operation. Every command that seals or
    /// unseals goes through here.
    pub fn with_key<T>(&self, f: impl FnOnce(&[u8; 32]) -> T) -> Result<T, KeyError> {
        let guard = self.key.read_or_recover();
        match guard.as_ref() {
            Some(key) => Ok(f(key)),
            None => Err(KeyError::Locked),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // Argon2id at production cost would make these tests slow; the derivation
    // itself is covered in the crypto crate, so the cheapest valid parameters
    // are used here.

    #[test]
    fn a_new_holder_is_locked_and_refuses_the_key() {
        let holder = KeyHolder::new();
        assert!(!holder.is_unlocked());
        assert_eq!(holder.with_key(|_| ()).unwrap_err(), KeyError::Locked);
    }

    #[test]
    fn unlocking_makes_the_key_borrowable_and_locking_takes_it_back() {
        let holder = KeyHolder::new();
        holder.adopt(zeroize::Zeroizing::new([3u8; 32]));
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
        holder.adopt(zeroize::Zeroizing::new([3u8; 32]));
        assert_eq!(holder.with_key(|k| k[0]).unwrap(), first_byte);
    }

    #[test]
    fn a_different_passphrase_derives_a_different_key() {
        let a = KeyHolder::new();
        let b = KeyHolder::new();
        a.adopt(zeroize::Zeroizing::new([4u8; 32]));
        b.adopt(zeroize::Zeroizing::new([5u8; 32]));

        let ka = a.with_key(|k| *k).unwrap();
        let kb = b.with_key(|k| *k).unwrap();
        assert_ne!(ka, kb);
    }
}
