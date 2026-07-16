//! Auto-accept commit — the trusted-folder bypass where an agent proposal is
//! materialised and recorded as `Accepted` in one shot (no prior pending row).
//!
//! The caller (the MCP server) holds the content key, seals all ciphertext
//! server-side under the correct associated data, mints the note/snapshot/op
//! ids, and builds the `ProposalRow` (and, for a new note, the `NoteRow` — it
//! owns the provenance placement and the frontmatter deferral). The engine
//! persists everything **verbatim** — it never re-mints an id, so the ciphertext
//! stays bound to the AD the reader will reconstruct — and owns the transaction
//! and event emission. This is what lets the engine serve the MCP write path
//! while staying ciphertext-shaped.

use mondview_db::{
    events, notes,
    notes::NoteRow,
    ops,
    proposals::{self, ProposalRow},
    snapshots,
    snapshots::SnapshotRow,
    DbError,
};
use serde_json::{json, Value};

use crate::error::{EngineError, EngineResult};
use crate::input::MaterializedSnapshotInput;
use crate::ops::{build_op_rows, OpInput, OwnedOpProvenance};
use crate::Engine;

/// The materialisation an auto-accept commits, sealed by the caller.
pub enum AutoAcceptCommit {
    /// Edit an existing note: the accepted ops (stamped with the proposal's
    /// provenance) plus a fresh head snapshot.
    Edit {
        note_id: String,
        ops: Vec<OpInput>,
        provenance: OwnedOpProvenance,
        snapshot: MaterializedSnapshotInput,
    },
    /// Create a new note: a caller-built `NoteRow` (carrying its `origin_*`
    /// provenance, path, and the deferred `"{}"` frontmatter) plus its initial
    /// snapshot.
    NewNote {
        note: NoteRow,
        snapshot: MaterializedSnapshotInput,
    },
}

impl Engine {
    /// Commit an already-decided auto-accept in one transaction: materialise the
    /// change, insert the `Accepted` proposal row, and emit `proposal.resolved`
    /// then `note.updated`; fan both out after commit. `resolved_event` projects
    /// the persisted proposal row into the caller-shaped `proposal.resolved`
    /// payload (the proposal DTO is a transport concern, mirroring the HTTP
    /// accept path); the engine builds the simple `note.updated` itself. Persists
    /// all caller-provided ids verbatim — never mints — so sealed ciphertext
    /// stays bound to its associated data.
    ///
    /// The `account_id` param is authoritative: the passed rows must carry the
    /// same account (they always do — the caller sets both from the authenticated
    /// pairing) and are rejected otherwise, so a caller can never write a row into
    /// another account through this seam.
    pub async fn commit_auto_accepted<F>(
        &self,
        account_id: &str,
        proposal: ProposalRow,
        commit: AutoAcceptCommit,
        resolved_event: F,
        now: &str,
    ) -> EngineResult<()>
    where
        F: FnOnce(&ProposalRow) -> Value,
    {
        if proposal.account_id != account_id {
            return Err(EngineError::not_authorized(
                "proposal account does not match the scoped account",
            ));
        }

        let mut tx = self.begin().await?;

        let (note_id, snapshot_id) = match commit {
            AutoAcceptCommit::Edit {
                note_id,
                ops,
                provenance,
                snapshot,
            } => {
                let op_rows =
                    build_op_rows(&ops, &note_id, account_id, now, &provenance.as_provenance());
                ops::insert_batch(&mut *tx, &op_rows).await?;
                let snapshot_row = new_snapshot_row(&note_id, snapshot, now);
                snapshots::insert(&mut *tx, &snapshot_row).await?;
                notes::touch_updated_at(&mut *tx, &note_id, account_id, now).await?;
                (note_id, snapshot_row.snapshot_id)
            }
            AutoAcceptCommit::NewNote { note, snapshot } => {
                if note.account_id != account_id {
                    return Err(EngineError::not_authorized(
                        "note account does not match the scoped account",
                    ));
                }
                let note_id = note.note_id.clone();
                notes::insert(&mut *tx, &note).await?;
                let snapshot_row = new_snapshot_row(&note_id, snapshot, now);
                snapshots::insert(&mut *tx, &snapshot_row).await?;
                (note_id, snapshot_row.snapshot_id)
            }
        };

        // The proposal is already resolved (Accepted, auto_accepted); insert it
        // directly rather than flipping a pending row.
        proposals::insert(&mut *tx, &proposal).await?;

        // proposal.resolved (projected from the row by the caller) then
        // note.updated (engine-shaped), both durable in this transaction; fanned
        // out after commit in order.
        let resolved_str = serde_json::to_string(&resolved_event(&proposal))?;
        events::insert(
            &mut *tx,
            account_id,
            "proposal.resolved",
            &resolved_str,
            now,
        )
        .await?;

        let note_event = json!({
            "type": "note.updated",
            "note_id": note_id,
            "snapshot_id": snapshot_id,
            "origin": null,
        });
        let note_str = serde_json::to_string(&note_event)?;
        events::insert(&mut *tx, account_id, "note.updated", &note_str, now).await?;

        tx.commit().await.map_err(DbError::from)?;

        self.emit_committed(account_id, resolved_str).await;
        self.emit_committed(account_id, note_str).await;
        Ok(())
    }
}

/// Build a head `SnapshotRow` from a caller-sealed snapshot. Nonce and AD live
/// inside the ciphertext envelope, so those columns are empty; `op_count` is 0
/// for a materialised snapshot. The `snapshot_id` is used verbatim.
fn new_snapshot_row(note_id: &str, snapshot: MaterializedSnapshotInput, now: &str) -> SnapshotRow {
    SnapshotRow {
        snapshot_id: snapshot.snapshot_id,
        note_id: note_id.to_string(),
        ciphertext: snapshot.ciphertext,
        nonce: String::new(),
        associated_data: String::new(),
        op_count: 0,
        created_at: now.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use mondview_core::{
        ad_for_snapshot, decrypt_envelope, encrypt_envelope, new_note_id, new_proposal_id,
        new_snapshot_id,
    };
    use mondview_db::{
        accounts::{self, AccountRow},
        pairings::{self, PairingRow},
        pool::test_pool,
        AccountStatus, NoteType, ProposalStatus,
    };

    /// The crux crypto guard: the engine must persist the caller's `note_id` and
    /// `snapshot_id` VERBATIM. If it re-minted either (e.g. by routing through the
    /// note-create minting path), the stored ciphertext would no longer decrypt
    /// under the AD the reader reconstructs — with no compile error. Here we seal
    /// under `ad_for_snapshot(note_id, snapshot_id)`, commit, re-read, and assert
    /// the ids are unchanged and the body round-trips.
    #[tokio::test]
    async fn new_note_commit_persists_ids_verbatim_and_round_trips() {
        let engine = Engine::without_sink(test_pool().await);
        let now = "2026-07-16T00:00:00Z";
        let account_id = "ACRN-AUTO-ACPT-TEST-0001";
        accounts::insert(
            engine.db(),
            &AccountRow {
                account_id: account_id.into(),
                passphrase_hash: "h".into(),
                kdf_params: "{}".into(),
                status: AccountStatus::Active,
                paid_through_at: None,
                last_login_at: None,
                polar_customer_id: None,
                created_at: now.into(),
            },
        )
        .await
        .unwrap();
        let pairing_id = "pair-auto-accept";
        pairings::insert(
            engine.db(),
            &PairingRow {
                pairing_id: pairing_id.into(),
                account_id: account_id.into(),
                label: "t".into(),
                wrapped_content_key: None,
                pairing_key: None,
                bearer_token_hash: None,
                created_at: now.into(),
                last_used_at: None,
                revoked_at: None,
                rate_limit_per_minute: None,
                auto_accept_hourly_cap: None,
            },
        )
        .await
        .unwrap();

        // MCP mints the ids, THEN seals under the snapshot AD.
        let note_id = new_note_id();
        let snapshot_id = new_snapshot_id();
        let proposal_id = new_proposal_id();
        let content_key = [7u8; 32];
        let ad = ad_for_snapshot(&note_id, &snapshot_id);
        let ciphertext = encrypt_envelope(b"streamed capture body", &content_key, &ad).unwrap();

        let note = NoteRow {
            note_id: note_id.clone(),
            account_id: account_id.into(),
            note_type: NoteType::capture(),
            title_ciphertext: String::new(),
            path: Some("captures/2026-07".into()),
            frontmatter: "{}".into(), // deferral: proposed frontmatter not materialised
            structure: None,
            created_at: now.into(),
            updated_at: now.into(),
            deleted_at: None,
            origin_pairing_id: Some(pairing_id.into()),
            origin_model: Some("claude-opus-4-8".into()),
            origin_prompt_hint: Some("log the sync".into()),
            origin_session_id: Some("run-7f3a".into()),
        };
        let proposal = ProposalRow {
            proposal_id: proposal_id.clone(),
            account_id: account_id.into(),
            target_note_id: None,
            pairing_id: pairing_id.into(),
            body_ciphertext: "sealed-body".into(),
            nonce: String::new(),
            associated_data: String::new(),
            status: ProposalStatus::Accepted,
            resolution_reason_ciphertext: None,
            created_at: now.into(),
            resolved_at: Some(now.into()),
            hints_json: None,
            auto_accepted: true,
            note_type: Some("capture".into()),
            frontmatter_json: None,
            schema_status: None,
            issues_json: None,
            model: None,
            prompt_hint: None,
            summary: None,
            session_id: None,
        };

        engine
            .commit_auto_accepted(
                account_id,
                proposal,
                AutoAcceptCommit::NewNote {
                    note,
                    snapshot: MaterializedSnapshotInput {
                        snapshot_id: snapshot_id.clone(),
                        ciphertext,
                    },
                },
                |row| json!({ "type": "proposal.resolved", "proposal": { "proposal_id": row.proposal_id } }),
                now,
            )
            .await
            .unwrap();

        // Re-read the head snapshot: ids must be verbatim, body must round-trip.
        let snap = snapshots::get_latest_for_note(engine.db(), &note_id, account_id)
            .await
            .unwrap()
            .expect("snapshot committed");
        assert_eq!(
            snap.snapshot_id, snapshot_id,
            "snapshot_id persisted verbatim"
        );
        let plaintext = decrypt_envelope(
            &snap.ciphertext,
            &content_key,
            &ad_for_snapshot(&note_id, &snap.snapshot_id),
        )
        .expect("round-trips under the reconstructed AD");
        assert_eq!(plaintext, b"streamed capture body");

        // The note carries agent origin; the proposal committed Accepted.
        let note = notes::get_by_id(engine.db(), &note_id, account_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(note.origin_pairing_id.as_deref(), Some(pairing_id));
        assert_eq!(note.frontmatter, "{}");
        let prop = proposals::get_by_id(engine.db(), &proposal_id, account_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(prop.status, ProposalStatus::Accepted);
        assert!(prop.auto_accepted);
    }
}
