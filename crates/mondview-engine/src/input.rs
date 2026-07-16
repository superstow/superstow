//! Transport-agnostic operation inputs.
//!
//! These are the shapes the engine's write methods accept, independent of how a
//! caller obtained them: the HTTP layer deserialises request JSON straight into
//! them (field names match the wire contract), and the MCP server constructs
//! them after sealing ciphertext server-side. Keeping them here — rather than in
//! either transport — is what lets one engine method serve both callers.
//!
//! Ciphertext fields are already sealed by the caller; the engine never
//! encrypts (see the crate docs). The metadata patch is tri-state: an absent
//! field is left unchanged, an explicit `null` clears the column.

use mondview_db::NoteType;
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;

use crate::ops::OpInput;

/// Argon2id key-derivation parameters. The single source of truth for this
/// shape: the signup request carries it, the account row stores its JSON, and
/// the login-params response returns it (`mondview-server`'s `wire` module
/// re-exports this type). Field names/order are the wire contract — do not add
/// `rename`/`skip`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct KdfParams {
    pub algorithm: String, // "argon2id"
    pub v: u32,            // 19 (Argon2 algorithm version)
    pub t: u32,
    pub m: u32,
    pub p: u32,
    pub salt: String, // base64; 16 raw bytes
}

/// Create an account: the client-computed passphrase hash (server-auth secret)
/// and the KDF parameters used to derive it. Field-identical to the wire signup
/// request so the HTTP layer deserialises into it directly.
#[derive(Debug, Clone, Deserialize)]
pub struct SignupInput {
    pub passphrase_hash: String,
    pub kdf_params: KdfParams,
}

/// Authenticate: the account number, the client-computed passphrase hash, and
/// whether to mint a long ("stay signed in") or short session. A struct rather
/// than loose `&str` args so the account id and the secret hash can't be
/// transposed at the call site. Field-identical to the wire login request —
/// note `remember` absent defaults to `true` (the prior always-long behaviour).
#[derive(Debug, Clone, Deserialize)]
pub struct LoginInput {
    pub account_id: String,
    pub passphrase_hash: String,
    #[serde(default = "default_true")]
    pub remember: bool,
}

fn default_true() -> bool {
    true
}

/// A snapshot the client supplies on note create. `snapshot_id` is optional —
/// the client may mint it so the AD envelope can be built before the request is
/// sent; when absent the engine mints one. `created_at` is always engine-minted.
#[derive(Debug, Clone, Deserialize)]
pub struct InitialSnapshotInput {
    pub snapshot_id: Option<String>,
    pub ciphertext: String,
    pub nonce: String,
    pub associated_data: String,
    pub op_count: i64,
}

/// A snapshot the client supplies on note patch. `snapshot_id` is required
/// because the AD envelope is built from it before sealing.
#[derive(Debug, Clone, Deserialize)]
pub struct PatchSnapshotInput {
    pub snapshot_id: String,
    pub ciphertext: String,
    pub nonce: String,
    pub associated_data: String,
    pub op_count: i64,
}

/// Create a note: an optional client-supplied id (validated + uniqueness-checked
/// when present, otherwise engine-minted), the note type, the initial head
/// snapshot, and any initial ops.
#[derive(Debug, Clone, Deserialize)]
pub struct NoteCreateInput {
    pub note_id: Option<String>,
    #[serde(rename = "type")]
    pub note_type: NoteType,
    pub initial_snapshot: InitialSnapshotInput,
    pub initial_ops: Vec<OpInput>,
}

/// Patch a note body: a new head snapshot, the ops that produced it, and the
/// `previous_snapshot_id` the edit was based on (for optimistic-concurrency
/// conflict detection).
#[derive(Debug, Clone, Deserialize)]
pub struct NotePatchInput {
    pub snapshot: PatchSnapshotInput,
    pub ops: Vec<OpInput>,
    pub previous_snapshot_id: String,
}

/// A client-sealed head snapshot supplied when accepting a proposal, so the
/// note's head reflects the accepted edit (the server can't re-key op ciphertext
/// under E2EE). Omitted for new-note accepts (they already create a snapshot).
#[derive(Debug, Clone, Deserialize)]
pub struct MaterializedSnapshotInput {
    pub snapshot_id: String,
    pub ciphertext: String,
}

/// Accept a proposal: optionally the reviewer's edited ops (re-sealed) and the
/// materialised head snapshot. Both absent = accept the proposal as-is (status
/// flip only).
#[derive(Debug, Clone, Default, Deserialize)]
pub struct ProposalAcceptInput {
    pub edited_ops: Option<Vec<OpInput>>,
    pub materialized_snapshot: Option<MaterializedSnapshotInput>,
}

/// Patch note metadata. Every field is tri-state: absent (outer `None`) leaves
/// the column unchanged; an explicit JSON `null` (inner `None`) clears it; a
/// value sets it. `note_type` and `frontmatter` have no "clear to null" state,
/// so they are a plain `Option`.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct NoteMetadataPatchInput {
    #[serde(default, rename = "type")]
    pub note_type: Option<NoteType>,
    #[serde(default, deserialize_with = "deser_opt_nullable")]
    pub path: Option<Option<String>>,
    #[serde(default)]
    pub frontmatter: Option<Value>,
    #[serde(default, deserialize_with = "deser_opt_nullable")]
    pub structure: Option<Option<Value>>,
}

/// Deserializer for `Option<Option<T>>` that distinguishes "field absent" from
/// "field explicitly null". Used with `#[serde(default)]`:
///
/// - Absent field (via `#[serde(default)]`): outer `None`.
/// - Present `null`: `Some(None)`.
/// - Present value: `Some(Some(value))`.
///
/// Plain serde conflates absent and null for `Option<Option<T>>` by treating
/// both as the outer `None`; this helper fixes that.
fn deser_opt_nullable<'de, D, T>(de: D) -> Result<Option<Option<T>>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::<T>::deserialize(de).map(Some)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn metadata_patch_distinguishes_absent_from_null() {
        // path absent, structure explicit null, frontmatter present.
        let patch: NoteMetadataPatchInput =
            serde_json::from_str(r#"{"structure": null, "frontmatter": {"a": 1}}"#).unwrap();
        assert!(patch.path.is_none(), "absent path -> outer None");
        assert_eq!(patch.structure, Some(None), "explicit null -> Some(None)");
        assert!(patch.frontmatter.is_some());
        assert!(patch.note_type.is_none());

        // path present with a value.
        let patch: NoteMetadataPatchInput = serde_json::from_str(r#"{"path": "a/b"}"#).unwrap();
        assert_eq!(patch.path, Some(Some("a/b".to_string())));
    }

    #[test]
    fn note_create_deserialises_type_field() {
        let input: NoteCreateInput = serde_json::from_str(
            r#"{"type":"capture","initial_snapshot":{"ciphertext":"c","nonce":"n","associated_data":"a","op_count":0},"initial_ops":[]}"#,
        )
        .unwrap();
        assert_eq!(input.note_type.as_str(), "capture");
        assert!(input.note_id.is_none());
        assert!(input.initial_snapshot.snapshot_id.is_none());
    }
}
