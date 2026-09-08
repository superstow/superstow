//! JSON shapes both ends of the relay exchange agree on.

use mondview_engine::SealedNote;
use serde::{Deserialize, Serialize};

/// One sealed note on the wire. Routing metadata in the clear, body under the
/// shared key. Field-identical to [`SealedNote`] so a conversion cannot drop
/// a column by forgetting it.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct WireNote {
    pub note_id: String,
    pub path: Option<String>,
    pub note_type: String,
    pub frontmatter: String,
    pub structure: Option<String>,
    pub updated_at: String,
    pub snapshot_id: String,
    pub ciphertext: String,
}

impl From<&SealedNote> for WireNote {
    fn from(n: &SealedNote) -> Self {
        Self {
            note_id: n.note_id.clone(),
            path: n.path.clone(),
            note_type: n.note_type.clone(),
            frontmatter: n.frontmatter.clone(),
            structure: n.structure.clone(),
            updated_at: n.updated_at.clone(),
            snapshot_id: n.snapshot_id.clone(),
            ciphertext: n.ciphertext.clone(),
        }
    }
}

impl From<WireNote> for SealedNote {
    fn from(n: WireNote) -> Self {
        Self {
            note_id: n.note_id,
            path: n.path,
            note_type: n.note_type,
            frontmatter: n.frontmatter,
            structure: n.structure,
            updated_at: n.updated_at,
            snapshot_id: n.snapshot_id,
            ciphertext: n.ciphertext,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PushRequest {
    /// SHA-256 of sorted (note_id, snapshot_id) pairs. An unchanged set is a
    /// no-op; a retry after a network failure is safe.
    pub digest: String,
    pub as_of: String,
    pub notes: Vec<WireNote>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum PushOutcome {
    Applied,
    Unchanged,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PushResponse {
    pub outcome: PushOutcome,
    pub as_of: String,
    pub digest: String,
    pub notes: usize,
}

/// A proposal as it travels from the relay to the desktop. Ciphertext is
/// forwarded as-is; the desktop opens it under the shared key.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WireProposal {
    pub proposal_id: String,
    pub target_note_id: Option<String>,
    pub pairing_id: String,
    pub body_ciphertext: String,
    pub created_at: String,
    pub note_type: Option<String>,
    pub frontmatter_json: Option<String>,
    pub schema_status: Option<String>,
    pub issues_json: Option<String>,
    pub model: Option<String>,
    pub prompt_hint: Option<String>,
    pub summary: Option<String>,
    pub session_id: Option<String>,
    pub base_snapshot_id: Option<String>,
    pub sealed_under: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PullResponse {
    pub proposals: Vec<WireProposal>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AckRequest {
    pub ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AckResponse {
    pub deleted: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RelayStatus {
    pub as_of: Option<String>,
    pub note_count: usize,
}

/// What the desktop sends to register a relay pairing, presenting its
/// account's provision credential. The pairing key is the desktop-minted
/// key that will unwrap the shared key; `wrapped_shared_key` is the shared
/// key sealed under it with the shared-key wrap tag — never the vault's
/// content key.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProvisionRequest {
    pub label: String,
    /// Base64 of the desktop's pairing key (32 bytes).
    pub pairing_key: String,
    /// The wrapped shared key, as `wrap_shared_key_for_pairing` produces.
    pub wrapped_shared_key: String,
    /// How long the returned bearer stays valid. `None` never expires.
    #[serde(default)]
    pub ttl_days: Option<i64>,
}

/// What a successful registration returns. The bearer token is shown once;
/// only its hash is stored.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProvisionResponse {
    pub pairing_id: String,
    pub bearer_token: String,
    pub account_id: String,
}
