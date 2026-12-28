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

/// The longest nonce, associated data and op kind accepted, in bytes. An
/// envelope carries its own nonce and associated data, so the web app sends
/// both empty; these leave room for the encoded 24 byte nonce and record ids
/// of a client that sends them, and for nothing else.
const MAX_NONCE_BYTES: usize = 64;
const MAX_ASSOCIATED_DATA_BYTES: usize = 1024;
const MAX_KIND_BYTES: usize = 64;
/// The most ops one write may carry. The web app sends none with a save and one
/// with an accept. Each is a row of ids and times, and an accept copies the
/// agent's name and session onto it, so a list of empty ones would store many
/// times what was sent.
const MAX_OPS: usize = 1;

fn validate_len(field: &str, value: &str, max: usize) -> EngineResult<()> {
    if value.len() > max {
        return Err(EngineError::invalid_input(format!(
            "{field} exceeds {max} bytes"
        )));
    }
    Ok(())
}

/// Bound the readable fields sent beside a sealed payload. They are stored and
/// not counted towards storage, so nothing else may travel in them. `field`
/// names the record they came with.
pub(crate) fn validate_beside_payload(
    field: &str,
    nonce: &str,
    associated_data: &str,
) -> EngineResult<()> {
    validate_len(&format!("{field}.nonce"), nonce, MAX_NONCE_BYTES)?;
    validate_len(
        &format!("{field}.associated_data"),
        associated_data,
        MAX_ASSOCIATED_DATA_BYTES,
    )
}

/// Refuse a list of more than [`MAX_OPS`] ops, and hold each op's sealed
/// payload to the note body limit: an op never carries more than the body it
/// changes. Length only; the payload stays opaque.
/// The fields beside it have their own, small limits. `field` names the list in
/// the refusal, which also names the op and the limit.
pub(crate) fn validate_ops(field: &str, inputs: &[OpInput]) -> EngineResult<()> {
    if inputs.len() > MAX_OPS {
        return Err(EngineError::invalid_input(format!(
            "{field} holds more than {MAX_OPS} op"
        )));
    }
    for (i, op) in inputs.iter().enumerate() {
        let field = format!("{field}[{i}]");
        validate_len(
            &format!("{field}.payload_ciphertext"),
            &op.payload_ciphertext,
            MAX_SNAPSHOT_BYTES,
        )?;
        validate_len(&format!("{field}.kind"), &op.kind, MAX_KIND_BYTES)?;
        validate_beside_payload(&field, &op.nonce, &op.associated_data)?;
    }
    Ok(())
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
