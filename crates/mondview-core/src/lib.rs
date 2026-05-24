#![forbid(unsafe_code)]

pub mod ad;
pub mod envelope;
pub mod ids;
pub mod kdf;
pub mod token;

mod crockford;

pub use ad::{
    ad_for_embedding, ad_for_mcp_wrapped_key, ad_for_op_under_proposal, ad_for_proposal,
    ad_for_snapshot,
};
pub use envelope::{decrypt_envelope, encrypt_envelope, EnvelopeError};
pub use ids::{
    new_account_id, new_note_id, new_op_id, new_pairing_id, new_proposal_id, new_session_id,
    new_snapshot_id,
};
pub use kdf::verify_passphrase_hash;
pub use token::{generate_pairing_bearer, verify_pairing_bearer};
