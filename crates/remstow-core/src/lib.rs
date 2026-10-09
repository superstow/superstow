#![forbid(unsafe_code)]

//! Server-side core. The content-encryption primitives (Argon2id KDF,
//! XChaCha20Poly1305 envelope, associated data, content-addressed IDs,
//! pairing tokens) now live in `remstow-crypto` so they can also compile to
//! wasm for the web app. This crate re-exports that surface unchanged, so
//! existing callers keep importing `remstow_core::<item>`.

pub use remstow_crypto::{
    ad_for_embedding, ad_for_key_wrap, ad_for_mcp_wrapped_key, ad_for_op_under_proposal,
    ad_for_proposal, ad_for_relay_at_rest, ad_for_shared_key_wrap, ad_for_snapshot,
    ad_for_working_copy, decrypt_envelope, derive_shared_key, encrypt_envelope,
    generate_pairing_bearer, new_account_id, new_note_id, new_oauth_client_id, new_oauth_code,
    new_oauth_state, new_op_id, new_pairing_id, new_proposal_id, new_session_id, new_snapshot_id,
    snapshot_id_for, stored_passphrase_hash, verify_pairing_bearer, verify_passphrase_hash,
    EnvelopeError,
};

// Module paths preserved for any caller reaching in by submodule.
pub use remstow_crypto::{ad, envelope, ids, kdf, token};
