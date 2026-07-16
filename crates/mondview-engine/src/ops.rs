//! Op-row construction — the single home for logic previously duplicated across
//! the HTTP proposal-accept handler, the note create/patch handlers, and the
//! MCP auto-accept path.

use mondview_core::new_op_id;
use mondview_db::ops::OpRow;
use serde::Deserialize;

/// A single op to persist. Ciphertext is already sealed by the caller (the web
/// client, or the MCP server which holds the content key). Transport-agnostic:
/// the HTTP layer deserialises request JSON into this directly; MCP constructs
/// it after sealing server-side.
#[derive(Debug, Clone, Deserialize)]
pub struct OpInput {
    pub kind: String,
    pub payload_ciphertext: String,
    pub nonce: String,
    pub associated_data: String,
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

/// Owned form of [`OpProvenance`], for inputs that carry provenance across an
/// API boundary (e.g. the MCP auto-accept commit, where the caller owns the
/// strings). Borrow it as an [`OpProvenance`] for [`build_op_rows`].
#[derive(Debug, Default, Clone)]
pub struct OwnedOpProvenance {
    pub pairing_id: Option<String>,
    pub model: Option<String>,
    pub prompt_hint: Option<String>,
    pub session_id: Option<String>,
}

impl OwnedOpProvenance {
    pub fn as_provenance(&self) -> OpProvenance<'_> {
        OpProvenance {
            pairing_id: self.pairing_id.as_deref(),
            model: self.model.as_deref(),
            prompt_hint: self.prompt_hint.as_deref(),
            session_id: self.session_id.as_deref(),
        }
    }
}

/// Build persistable op rows from inputs, minting an id per op and stamping the
/// shared timestamp + provenance. Behaviour is identical to the prior inline
/// builders; this is their single source of truth.
pub fn build_op_rows(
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
