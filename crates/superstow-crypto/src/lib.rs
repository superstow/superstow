#![forbid(unsafe_code)]

//! Portable content-encryption primitives shared by every superstow surface.
//!
//! This crate is the single source of truth for the wire crypto: the Argon2id
//! key derivation, the XChaCha20Poly1305 envelope, and the associated-data
//! constructors that bind each ciphertext to its context. It has no async,
//! server, or database dependencies, so it compiles both native (server,
//! bridge) and to `wasm32` (the web app, replacing `hash-wasm` +
//! `@noble/ciphers`). One implementation everywhere dissolves the
//! JS-vs-Rust ciphertext-parity risk.
//!
//! The `webpush` feature adds the `webpush` module: the server's Web Push keys
//! and payload encryption. It is off by default, so the wasm build does not
//! carry it.

pub mod ad;
pub mod envelope;
pub mod ids;
pub mod kdf;
pub mod shared_key;
pub mod token;

pub mod bridge_wrap;
mod crockford;

#[cfg(feature = "webpush")]
pub mod webpush;

pub use ad::{
    ad_for_bridge_wrap, ad_for_key_wrap, ad_for_mcp_wrapped_key, ad_for_note_meta,
    ad_for_op_under_proposal, ad_for_proposal, ad_for_proposal_meta, ad_for_shared_key_wrap,
    ad_for_snapshot, ad_for_vault_doc, ad_for_working_copy,
};
pub use envelope::{decrypt_envelope, encrypt_envelope, EnvelopeError};
pub use ids::{
    new_account_id, new_note_id, new_op_id, new_pairing_id, new_proposal_id, new_session_id,
    new_snapshot_id,
};
pub use kdf::{
    compute_passphrase_hash, derive_kek, stored_passphrase_hash, verify_passphrase_hash,
};
pub use shared_key::{derive_shared_key, derive_shared_key_version, SHARED_KEY_LABEL_V1};
pub use token::{generate_pairing_bearer, random_secret, session_id_for, verify_pairing_bearer};
