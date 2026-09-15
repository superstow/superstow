//! JSON shapes both ends of the relay exchange agree on.

use remstow_engine::SealedNote;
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
    /// SHA-256 over the sorted (note_id, snapshot_id) pairs AND the sorted
    /// shared-folder list. An unchanged set is a no-op; a retry after a
    /// network failure is safe.
    ///
    /// The folders are in the digest deliberately. Sharing an empty folder
    /// changes no note, so a notes-only digest was unchanged, the push was
    /// answered "unchanged", and the new folder never reached the relay at
    /// all -- the no-op optimisation silently swallowed the only thing the
    /// push was for.
    pub digest: String,
    pub as_of: String,
    pub notes: Vec<WireNote>,
    /// The folders the desktop shared with agents. Absent from a desktop
    /// running an older build, which then behaves as before.
    #[serde(default)]
    pub shared_folders: Vec<String>,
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
    /// The proposed destination path. Absent on a relay running an older
    /// build, in which case the accept falls back to naming by title.
    #[serde(default)]
    pub path: Option<String>,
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

impl WireProposal {
    /// The wire view of a stored proposal row — what the relay's pull serves.
    pub fn from_row(row: remstow_db::proposals::ProposalRow) -> Self {
        Self {
            proposal_id: row.proposal_id,
            target_note_id: row.target_note_id,
            pairing_id: row.pairing_id,
            body_ciphertext: row.body_ciphertext,
            created_at: row.created_at,
            note_type: row.note_type,
            frontmatter_json: row.frontmatter_json,
            path: row.path,
            schema_status: row.schema_status,
            issues_json: row.issues_json,
            model: row.model,
            prompt_hint: row.prompt_hint,
            summary: row.summary,
            session_id: row.session_id,
            base_snapshot_id: row.base_snapshot_id,
            sealed_under: row.sealed_under,
        }
    }

    /// The stored row a pulled proposal becomes: exactly as received, sealed
    /// under whatever the wire says (the engine's ingest validates that it is
    /// the shared-key seal), pending, with nothing resolved and no hints —
    /// those are computed after the fact, and the agent's provenance fields
    /// ride along untouched.
    pub fn into_row(self, account_id: &str) -> remstow_db::proposals::ProposalRow {
        remstow_db::proposals::ProposalRow {
            proposal_id: self.proposal_id,
            account_id: account_id.to_string(),
            target_note_id: self.target_note_id,
            pairing_id: self.pairing_id,
            body_ciphertext: self.body_ciphertext,
            nonce: String::new(),
            associated_data: String::new(),
            status: remstow_db::ProposalStatus::Pending,
            resolution_reason_ciphertext: None,
            created_at: self.created_at,
            resolved_at: None,
            hints_json: None,
            auto_accepted: false,
            note_type: self.note_type,
            frontmatter_json: self.frontmatter_json,
            path: self.path,
            schema_status: self.schema_status,
            issues_json: self.issues_json,
            model: self.model,
            prompt_hint: self.prompt_hint,
            summary: self.summary,
            session_id: self.session_id,
            base_snapshot_id: self.base_snapshot_id,
            sealed_under: self.sealed_under,
        }
    }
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

#[cfg(test)]
mod tests {
    use super::*;

    fn row_with_path(path: Option<&str>) -> remstow_db::proposals::ProposalRow {
        remstow_db::proposals::ProposalRow {
            proposal_id: "prop-1".into(),
            account_id: "ACRN-RELAY-01".into(),
            target_note_id: None,
            path: path.map(str::to_string),
            pairing_id: "pair-1".into(),
            body_ciphertext: "CIPHER".into(),
            nonce: String::new(),
            associated_data: String::new(),
            status: remstow_db::ProposalStatus::Pending,
            resolution_reason_ciphertext: None,
            created_at: "2026-09-07T00:00:00Z".into(),
            resolved_at: None,
            hints_json: None,
            auto_accepted: false,
            note_type: Some("capture".into()),
            frontmatter_json: None,
            schema_status: Some("clean".into()),
            issues_json: None,
            model: None,
            prompt_hint: None,
            summary: None,
            session_id: None,
            base_snapshot_id: None,
            sealed_under: remstow_db::proposals::SEALED_UNDER_SHARED.into(),
        }
    }

    /// The proposed destination survives the round trip from the relay's stored
    /// row, over the pull wire, and back into the desktop's row.
    ///
    /// This is the leg that made the bug visible: a relay proposal always
    /// queues (a sealed payload can never auto-accept), so it always reaches
    /// the accept path that files the note -- and with no path on the wire the
    /// note landed as "Untitled" at the vault root.
    #[test]
    fn the_proposed_path_survives_the_pull_wire() {
        let wire = WireProposal::from_row(row_with_path(Some("work/notes/mcp-test")));
        assert_eq!(wire.path.as_deref(), Some("work/notes/mcp-test"));

        // Over the wire as JSON, not just in memory.
        let json = serde_json::to_string(&wire).unwrap();
        let decoded: WireProposal = serde_json::from_str(&json).unwrap();
        let ingested = decoded.into_row("ACRN-RELAY-01");
        assert_eq!(
            ingested.path.as_deref(),
            Some("work/notes/mcp-test"),
            "the destination must reach the desktop's queue"
        );
    }

    /// A relay running a build that predates the column sends no `path` at all.
    /// That must decode as "no proposed path" -- the pre-fix behaviour, where
    /// accept names the note after its title -- rather than failing the pull
    /// and stranding the whole queue.
    #[test]
    fn a_pull_without_a_path_field_still_decodes() {
        let json = serde_json::json!({
            "proposal_id": "prop-1",
            "target_note_id": null,
            "pairing_id": "pair-1",
            "body_ciphertext": "CIPHER",
            "created_at": "2026-09-07T00:00:00Z",
            "note_type": "capture",
            "frontmatter_json": null,
            "schema_status": "clean",
            "issues_json": null,
            "model": null,
            "prompt_hint": null,
            "summary": null,
            "session_id": null,
            "base_snapshot_id": null,
            "sealed_under": "shared"
        })
        .to_string();
        let decoded: WireProposal = serde_json::from_str(&json).expect("must still decode");
        assert!(decoded.path.is_none());
    }
}
