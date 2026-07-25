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
