//! Shared test fixtures.
//!
//! Every test module used to inline the same `signup(SignupInput{
//! kdf_params: KdfParams{…} })` block; this centralises it so the fixture has
//! one home.

#![cfg(test)]

use mondview_engine::{Engine, KdfParams, SignupInput};

/// A signup input with the cheapest valid KDF params — the derivation itself is
/// covered in the crypto crate, so tests do not pay for production Argon2id.
pub fn signup_input() -> SignupInput {
    SignupInput {
        passphrase_hash: "a".repeat(64),
        kdf_params: KdfParams {
            algorithm: "argon2id".into(),
            v: 19,
            t: 2,
            m: 19456,
            p: 1,
            salt: "AAAAAAAAAAAAAAAAAAAAAA==".into(),
        },
    }
}

/// Create one account on `engine` and return its id.
pub async fn new_account(engine: &Engine) -> String {
    engine
        .signup(signup_input(), None)
        .await
        .expect("signup")
        .0
        .account_id
}

/// What a fake keyring recorded: which account entry, and the key written.
pub type StoredEntry = std::sync::Arc<std::sync::Mutex<Option<(String, [u8; 32])>>>;

/// Stands in for the OS keyring, and records what was written.
///
/// Shared because two suites need it: the identity tests assert *what* gets
/// stored, and the journey test needs a keyring at all on a headless machine
/// where no Secret Service is running.
#[derive(Clone, Default)]
pub struct FakeStore {
    pub available: bool,
    pub stored: StoredEntry,
    pub account: String,
}

impl crate::keychain::SecretStore for FakeStore {
    fn available(&self) -> bool {
        self.available
    }
    fn store(&self, key: &[u8; 32]) -> Result<(), crate::keychain::KeychainError> {
        *self.stored.lock().unwrap() = Some((self.account.clone(), *key));
        Ok(())
    }
    fn load(&self) -> Result<Option<zeroize::Zeroizing<[u8; 32]>>, crate::keychain::KeychainError> {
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
