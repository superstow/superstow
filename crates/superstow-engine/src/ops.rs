//! Op-row construction — the single home for logic shared by the proposal
//! accept and the note create/patch paths.

use serde::Deserialize;
use superstow_crypto::new_op_id;
use superstow_db::ops::OpRow;

use crate::error::{EngineError, EngineResult};
use crate::sealed::MAX_SNAPSHOT_BYTES;

/// A single op to persist. Ciphertext is already sealed by the caller. The
/// HTTP layer deserialises request JSON into this directly.
#[derive(Debug, Clone, Deserialize)]
pub struct OpInput {
    pub kind: String,
    pub payload_ciphertext: String,
    pub nonce: String,
    pub associated_data: String,
}

/// Hold each op's sealed payload to the note body limit: an op never carries
/// more than the body it changes. Length only; the payload stays opaque.
/// `field` names the list in the refusal, which also names the op and the limit.
pub(crate) fn validate_op_sizes(field: &str, inputs: &[OpInput]) -> EngineResult<()> {
    match inputs
        .iter()
        .position(|o| o.payload_ciphertext.len() > MAX_SNAPSHOT_BYTES)
    {
        Some(i) => Err(EngineError::invalid_input(format!(
            "{field}[{i}].payload_ciphertext exceeds {MAX_SNAPSHOT_BYTES} bytes"
        ))),
        None => Ok(()),
    }
}

/// Agent provenance stamped onto each accepted op — the origin carried over
/// from the proposal so it survives as immutable note history. Records *where a
/// change came from* (the agent proposal), not verbatim authorship.
#[derive(Debug, Default, Clone)]
pub struct OpProvenance<'a> {
    pub pairing_id: Option<&'a str>,
    pub model: Option<&'a str>,
    pub prompt_hint: Option<&'a str>,
    pub session_id: Option<&'a str>,
}

/// Build persistable op rows from inputs, minting an id per op and stamping the
/// shared timestamp + provenance. Behaviour is identical to the prior inline
/// builders; this is their single source of truth.
pub(crate) fn build_op_rows(
    inputs: &[OpInput],
    note_id: &str,
    account_id: &str,
    at: &str,
    prov: &OpProvenance<'_>,
) -> Vec<OpRow> {
    inputs
        .iter()
        .map(|o| OpRow {
            op_id: new_op_id(),
            note_id: note_id.to_string(),
            account_id: account_id.to_string(),
            kind: o.kind.clone(),
            payload_ciphertext: o.payload_ciphertext.clone(),
            nonce: o.nonce.clone(),
            associated_data: o.associated_data.clone(),
            created_at: at.to_string(),
            pairing_id: prov.pairing_id.map(str::to_string),
            model: prov.model.map(str::to_string),
            prompt_hint: prov.prompt_hint.map(str::to_string),
            session_id: prov.session_id.map(str::to_string),
        })
        .collect()
}
