//! Transport-agnostic operation inputs.
//!
//! These are the shapes the engine's write methods accept, independent of how a
//! caller obtained them: the HTTP layer deserialises request JSON straight into
//! them (field names match the wire contract).
//!
//! Ciphertext fields are already sealed by the caller; the engine never
//! encrypts (see the crate docs). The metadata patch is tri-state: an absent
//! field is left unchanged, an explicit `null` clears the column.

use serde::{Deserialize, Serialize};

use crate::ops::OpInput;

/// Argon2id key-derivation parameters. The single source of truth for this
/// shape: the signup request carries it, the account row stores its JSON, and
/// the login-params response returns it (`superstow-server`'s `wire` module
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

/// Create a key wrap ("door"): the content key sealed under a KEK, and the KDF
/// parameters that KEK was derived with. The engine stores it and never opens
/// it. Field-identical to the wire request.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct KeyWrapInput {
    pub wrapped_key: String,
    pub kdf_params: KdfParams,
}

/// Change the passphrase. Proves the current one, then replaces the login hash,
/// its KDF parameters and the passphrase door together, so the three can never
/// disagree. The new wrap is sealed under a KEK derived with `new_kdf_params`.
/// Unknown fields are refused: a renamed field must fail loudly, not be
/// silently dropped and leave the old door in place.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ChangePassphraseInput {
    pub current_passphrase_hash: String,
    pub new_passphrase_hash: String,
    pub new_kdf_params: KdfParams,
    pub new_wrapped_key: String,
}

/// A snapshot the client supplies on note create. `snapshot_id` is optional —
/// the client may mint it so the AD envelope can be built before the request is
/// sent; when absent the engine mints one. `created_at` is always engine-minted.
///
/// `ciphertext` is deliberately tri-state, mirroring the client's own
/// `body: string | null`:
///
/// - absent / `null` — a **placeholder**: the note exists but has no body yet
///   (an empty note before its first save). Nothing was sealed because there was
///   nothing to seal.
/// - `""` — **rejected**. A caller that meant to seal a body and produced an
///   empty string has failed silently, and the resulting note would be
///   permanently unreadable. Failing loudly here matches the strict read path.
/// - a value — a sealed body, stored verbatim.
///
/// Collapsing the first two into one empty string is what previously let the
/// client and the engine disagree about whether a placeholder was legal.
#[derive(Debug, Clone, Deserialize)]
pub struct InitialSnapshotInput {
    pub snapshot_id: Option<String>,
    /// What the client hands over: sealed bytes. The engine stores what it is
    /// handed and never interprets it.
    #[serde(default)]
    pub payload: Option<String>,
    pub nonce: String,
    pub associated_data: String,
    pub op_count: i64,
}

/// A snapshot the client supplies on note patch. `snapshot_id` is required
/// because the AD envelope is built from it before sealing.
#[derive(Debug, Clone, Deserialize)]
pub struct PatchSnapshotInput {
    pub snapshot_id: String,
    /// The key the client sealed `payload` under (0 content, n shared vn).
    /// When present it must be the note's current key, or the write is stale:
    /// a body sealed under the wrong key would be unopenable once stored.
    #[serde(default)]
    pub seal_key: Option<i64>,
    /// See [`InitialSnapshotInput::payload`].
    pub payload: String,
    pub nonce: String,
    pub associated_data: String,
    pub op_count: i64,
}

/// Create a note: an optional client-supplied id (validated + uniqueness-checked
/// when present, otherwise engine-minted), the initial head snapshot, and any
/// initial ops.
#[derive(Debug, Clone, Deserialize)]
pub struct NoteCreateInput {
    pub note_id: Option<String>,
    /// The web app's sealed metadata (path, frontmatter, structure), written in
    /// the same transaction as the note so a new note is never briefly
    /// unfiled on the server.
    #[serde(default)]
    pub meta: Option<String>,
    /// The note's effective agent access level, computed in the browser from
    /// its folder's rules. Absent means private.
    #[serde(default)]
    pub access: Option<superstow_db::types::Access>,
    /// The version of the sealed access rules `access` was computed from. When
    /// present it must be current, or the create is a conflict: a tab holding
    /// stale rules must not file a note at a level the rules no longer give.
    #[serde(default)]
    pub rules_version: Option<i64>,
    /// The key the body and metadata were sealed under: 0 the content key, n
    /// shared key version n. Must fit `access`, as for any other write.
    #[serde(default)]
    pub seal_key: Option<i64>,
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
    /// See [`PatchSnapshotInput::seal_key`].
    #[serde(default)]
    pub seal_key: Option<i64>,
    /// See [`InitialSnapshotInput::payload`].
    pub payload: String,
}

/// Accept a proposal: optionally the reviewer's edited ops (re-sealed) and the
/// materialised head snapshot. Both absent = accept the proposal as-is (status
/// flip only).
#[derive(Debug, Clone, Default, Deserialize)]
pub struct ProposalAcceptInput {
    pub edited_ops: Option<Vec<OpInput>>,
    pub materialized_snapshot: Option<MaterializedSnapshotInput>,
    /// A new note's accept only: the note the browser made for the proposal.
    /// The browser derives its id from the content key, so the server cannot
    /// work it out; it records the proposal's agent origin on that note. Absent
    /// (an older client) = accepted with no origin recorded.
    #[serde(default)]
    pub note_id: Option<String>,
    /// An edit's accept only: the head the reviewer merged the proposal
    /// against, after the note changed since the agent read it. The conflict
    /// check then runs against this head instead of the agent's, so a change
    /// made after it is still refused. Absent = the proposal's own base.
    #[serde(default)]
    pub base_snapshot_id: Option<String>,
}

/// Undo an accept. `note_id`: as on [`ProposalAcceptInput`], the note a new
/// note's accept recorded an origin on, so the undo can take it off again.
/// Ignored for an edit. The whole body is optional on the wire.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct ProposalUndoInput {
    #[serde(default)]
    pub note_id: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn note_create_ignores_a_legacy_type_field() {
        // Older clients still send `type`; it is ignored, not refused.
        let input: NoteCreateInput = serde_json::from_str(
            r#"{"type":"capture","initial_snapshot":{"ciphertext":"c","nonce":"n","associated_data":"a","op_count":0},"initial_ops":[]}"#,
        )
        .unwrap();
        assert!(input.note_id.is_none());
        assert!(input.initial_snapshot.snapshot_id.is_none());
    }
}
