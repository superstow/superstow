//! Proposal review operations — accept, reject, dismiss, undo. Each resolves a
//! proposal in a single transaction covering its domain writes plus the durable
//! event insert, then fans the event out live after commit.
//!
//! The emitted event embeds a transport-shaped proposal DTO, which the engine
//! deliberately does not know about. Callers pass an `event_builder` closure
//! that projects the resolved [`ProposalRow`] into the event payload; the engine
//! owns *when* (in-tx, post-commit) and *whether* it fires, the caller owns the
//! payload *shape*. The resolved row handed to the builder is constructed
//! in-memory from the same values written to the row, so it is byte-identical to
//! a re-read without the extra round-trip.

use mondview_db::{
    events, notes, ops,
    proposals::{self, ProposalRow},
    snapshots::{self, SnapshotRow},
    DbError, ProposalStatus,
};
use serde_json::{json, Value};
use time::{format_description::well_known::Rfc3339, OffsetDateTime};

use crate::error::{EngineError, EngineResult};
use crate::input::ProposalAcceptInput;
use crate::ops::{build_op_rows, OpProvenance};
use crate::{now_iso, Engine};

/// Ceiling for a materialised snapshot's ciphertext. A legitimate value is the
/// base64 of a 1 MiB plaintext body plus envelope overhead (~1.33 MiB); 1.5 MiB
/// gives headroom while sitting below axum's 2 MiB request-body limit, so this is
/// a tighter, semantic bound (clean 400 + reason) rather than a raw 413.
const MAX_SNAPSHOT_CIPHERTEXT_BYTES: usize = 1536 * 1024;

/// The proposal row as it stands after a status transition, built in-memory from
/// `base` with exactly the columns `proposals::update_status` writes. Matches a
/// post-write re-read (nothing else on the row changes during a resolve).
fn resolved_row(
    base: &ProposalRow,
    status: ProposalStatus,
    resolved_at: Option<String>,
    reason: Option<String>,
) -> ProposalRow {
    ProposalRow {
        status,
        resolved_at,
        resolution_reason_ciphertext: reason,
        ..base.clone()
    }
}

impl Engine {
    /// Accept a proposal: optionally apply the reviewer's edited ops (stamped
    /// with the proposal's agent provenance) and materialise a fresh head
    /// snapshot, then flip the proposal to `Accepted`. Emits `proposal.resolved`.
    /// Only edits (a `target_note_id`) are supported; new-note acceptance with
    /// ops is rejected.
    pub async fn accept_proposal<F>(
        &self,
        account_id: &str,
        proposal_id: &str,
        input: ProposalAcceptInput,
        event_builder: F,
    ) -> EngineResult<ProposalRow>
    where
        F: FnOnce(&ProposalRow) -> Value,
    {
        let now = now_iso();

        // Everything — the pending re-check, the target-note conflict detection,
        // and the writes — runs in one transaction (BEGIN IMMEDIATE takes the
        // write lock up front). This makes the accept atomic: a concurrent
        // accept or note edit can't land between the "still pending / note
        // unchanged" checks and this accept's writes. Early returns drop `tx`,
        // rolling back cleanly, so a rejected accept leaves nothing written.
        let mut tx = self.begin().await?;

        let proposal = proposals::get_by_id(&mut *tx, proposal_id, account_id)
            .await?
            .ok_or_else(|| EngineError::not_found("proposal not found"))?;
        if proposal.status != ProposalStatus::Pending {
            return Err(EngineError::invalid_input("proposal is not pending"));
        }

        if let Some(note_id) = &proposal.target_note_id {
            let note = notes::get_by_id(&mut *tx, note_id, account_id)
                .await?
                .ok_or_else(|| EngineError::not_found("target note not found"))?;

            // Conflict: the note was updated after this proposal was created.
            if note.updated_at > proposal.created_at {
                let latest_ops = ops::list_since(&mut *tx, note_id, account_id, "").await?;
                let current_head_op_id = latest_ops
                    .last()
                    .map(|o| o.op_id.clone())
                    .unwrap_or_default();
                return Err(EngineError::conflict(
                    "target note has been updated since this proposal was created",
                    json!({
                        "current_head_op_id": current_head_op_id,
                        "changed_paragraphs": [],
                    }),
                ));
            }

            if let Some(snap) = &input.materialized_snapshot {
                if snap.snapshot_id.trim().is_empty() || snap.snapshot_id.len() > 128 {
                    return Err(EngineError::invalid_input(
                        "materialized_snapshot.snapshot_id is missing or malformed",
                    ));
                }
                if snap.ciphertext.len() > MAX_SNAPSHOT_CIPHERTEXT_BYTES {
                    return Err(EngineError::invalid_input(
                        "materialized_snapshot.ciphertext exceeds the size limit",
                    ));
                }
            }
        } else if input.edited_ops.as_ref().is_some_and(|v| !v.is_empty()) {
            return Err(EngineError::invalid_input(
                "edited_ops requires a target_note_id; new-note acceptance is not yet supported",
            ));
        }

        if let Some(note_id) = &proposal.target_note_id {
            // Accepted ops carry the proposal's agent provenance so the change's
            // origin persists as immutable note history ("proposed by", not
            // "typed by") even if the reviewer tweaked the body before accepting.
            if let Some(ops_input) = &input.edited_ops {
                if !ops_input.is_empty() {
                    let prov = OpProvenance {
                        pairing_id: Some(proposal.pairing_id.as_str()),
                        model: proposal.model.as_deref(),
                        prompt_hint: proposal.prompt_hint.as_deref(),
                        session_id: proposal.session_id.as_deref(),
                    };
                    let op_rows = build_op_rows(ops_input, note_id, account_id, &now, &prov);
                    ops::insert_batch(&mut *tx, &op_rows).await?;
                    notes::touch_updated_at(&mut *tx, note_id, account_id, &now).await?;
                }
            }
            // Materialise the edit into a fresh head snapshot (same timestamp as
            // the ops, so undo reverts them together). Sealed by the client under
            // the snapshot AD.
            if let Some(snap) = &input.materialized_snapshot {
                let snapshot_row = SnapshotRow {
                    snapshot_id: snap.snapshot_id.clone(),
                    note_id: note_id.to_string(),
                    ciphertext: snap.ciphertext.clone(),
                    nonce: String::new(),
                    associated_data: String::new(),
                    op_count: 0,
                    created_at: now.clone(),
                };
                snapshots::insert(&mut *tx, &snapshot_row).await?;
                notes::touch_updated_at(&mut *tx, note_id, account_id, &now).await?;
            }
        }
        proposals::update_status(
            &mut *tx,
            proposal_id,
            account_id,
            ProposalStatus::Accepted,
            Some(&now),
            None,
        )
        .await?;

        let updated = resolved_row(&proposal, ProposalStatus::Accepted, Some(now.clone()), None);
        let payload_str = serde_json::to_string(&event_builder(&updated))?;
        events::insert(
            &mut *tx,
            account_id,
            "proposal.resolved",
            &payload_str,
            &now,
        )
        .await?;
        tx.commit().await.map_err(DbError::from)?;

        self.emit_committed(account_id, payload_str).await;
        Ok(updated)
    }

    /// Reject a pending proposal (optionally recording a sealed reason). Emits
    /// `proposal.resolved`.
    pub async fn reject_proposal<F>(
        &self,
        account_id: &str,
        proposal_id: &str,
        reason_ciphertext: Option<&str>,
        event_builder: F,
    ) -> EngineResult<ProposalRow>
    where
        F: FnOnce(&ProposalRow) -> Value,
    {
        self.resolve_pending(
            account_id,
            proposal_id,
            ProposalStatus::Rejected,
            reason_ciphertext,
            "proposal.resolved",
            event_builder,
        )
        .await
    }

    /// Dismiss a pending proposal (no reason). Emits `proposal.resolved`.
    pub async fn dismiss_proposal<F>(
        &self,
        account_id: &str,
        proposal_id: &str,
        event_builder: F,
    ) -> EngineResult<ProposalRow>
    where
        F: FnOnce(&ProposalRow) -> Value,
    {
        self.resolve_pending(
            account_id,
            proposal_id,
            ProposalStatus::Dismissed,
            None,
            "proposal.resolved",
            event_builder,
        )
        .await
    }

    /// Shared body for the single-write resolves (reject/dismiss): flip a pending
    /// proposal to `status` and emit its resolution event in one transaction.
    async fn resolve_pending<F>(
        &self,
        account_id: &str,
        proposal_id: &str,
        status: ProposalStatus,
        reason_ciphertext: Option<&str>,
        event_type: &str,
        event_builder: F,
    ) -> EngineResult<ProposalRow>
    where
        F: FnOnce(&ProposalRow) -> Value,
    {
        let proposal = proposals::get_by_id(&self.db, proposal_id, account_id)
            .await?
            .ok_or_else(|| EngineError::not_found("proposal not found"))?;
        if proposal.status != ProposalStatus::Pending {
            return Err(EngineError::invalid_input("proposal is not pending"));
        }

        let now = now_iso();

        let mut tx = self.begin().await?;
        proposals::update_status(
            &mut *tx,
            proposal_id,
            account_id,
            status,
            Some(&now),
            reason_ciphertext,
        )
        .await?;

        let updated = resolved_row(
            &proposal,
            status,
            Some(now.clone()),
            reason_ciphertext.map(str::to_string),
        );
        let payload_str = serde_json::to_string(&event_builder(&updated))?;
        events::insert(&mut *tx, account_id, event_type, &payload_str, &now).await?;
        tx.commit().await.map_err(DbError::from)?;

        self.emit_committed(account_id, payload_str).await;
        Ok(updated)
    }

    /// Undo a resolved proposal: reverse the ops/snapshot an accept materialised
    /// (by their shared resolve timestamp), restore the note's `updated_at`, and
    /// re-open the proposal as `Pending`. Emits `proposal.created`. Idempotent
    /// when already pending (returns it unchanged, no event). Auto-accepted
    /// new-note proposals cannot be undone this way (the note is a normal note
    /// now — delete it instead). Interactive accepts have a ten-second window.
    pub async fn undo_proposal<F>(
        &self,
        account_id: &str,
        proposal_id: &str,
        event_builder: F,
    ) -> EngineResult<ProposalRow>
    where
        F: FnOnce(&ProposalRow) -> Value,
    {
        let proposal = proposals::get_by_id(&self.db, proposal_id, account_id)
            .await?
            .ok_or_else(|| EngineError::not_found("proposal not found"))?;

        // Already pending is idempotent — no state change, no event.
        if proposal.status == ProposalStatus::Pending {
            return Ok(proposal);
        }

        // An auto-accepted *new* note is a normal note now; reversing it means
        // deleting that note, not re-queuing the proposal.
        if proposal.auto_accepted && proposal.target_note_id.is_none() {
            return Err(EngineError::invalid_input(
                "this auto-accepted note is a normal note now — delete it from the vault to remove it",
            ));
        }

        let resolved_at = proposal
            .resolved_at
            .as_deref()
            .ok_or_else(|| EngineError::invalid_input("proposal has no resolved_at timestamp"))?;

        // The ten-second undo window applies only to interactive accepts;
        // auto-accepts had no human present, so the wall-clock window is
        // meaningless there (they stay reversible from History).
        if !proposal.auto_accepted {
            let resolved = OffsetDateTime::parse(resolved_at, &Rfc3339)
                .map_err(|_| EngineError::invalid_input("invalid resolved_at timestamp"))?;
            let window = OffsetDateTime::now_utc() - resolved;
            if window.whole_seconds() > 10 {
                return Err(EngineError::invalid_input(
                    "undo window has expired (10 seconds)",
                ));
            }
        }

        let now = now_iso();

        let mut tx = self.begin().await?;
        // Reverse the accept's ops + materialised snapshot (both stamped with
        // `resolved_at`) so reads revert together, then restore `updated_at` to
        // the latest surviving op/snapshot.
        if proposal.status == ProposalStatus::Accepted {
            if let Some(note_id) = &proposal.target_note_id {
                ops::delete_for_note_at(&mut *tx, note_id, account_id, resolved_at).await?;
                snapshots::delete_for_note_at(&mut *tx, note_id, account_id, resolved_at).await?;

                let remaining = ops::list_since(&mut *tx, note_id, account_id, "").await?;
                let snap = snapshots::get_latest_for_note(&mut *tx, note_id, account_id).await?;
                let snap_at = snap.as_ref().map(|s| s.created_at.as_str()).unwrap_or("");
                let op_at = remaining
                    .last()
                    .map(|o| o.created_at.as_str())
                    .unwrap_or("");
                let restored_at = if op_at > snap_at { op_at } else { snap_at };
                if !restored_at.is_empty() {
                    notes::touch_updated_at(&mut *tx, note_id, account_id, restored_at).await?;
                }
            }
        }
        proposals::update_status(
            &mut *tx,
            proposal_id,
            account_id,
            ProposalStatus::Pending,
            None,
            None,
        )
        .await?;

        let updated = resolved_row(&proposal, ProposalStatus::Pending, None, None);
        let payload_str = serde_json::to_string(&event_builder(&updated))?;
        events::insert(&mut *tx, account_id, "proposal.created", &payload_str, &now).await?;
        tx.commit().await.map_err(DbError::from)?;

        self.emit_committed(account_id, payload_str).await;
        Ok(updated)
    }

    /* ───────────────────────────── reads ───────────────────────────── */

    /// One proposal by id, or `None` when it doesn't exist or belongs to
    /// another account.
    pub async fn get_proposal(
        &self,
        account_id: &str,
        proposal_id: &str,
    ) -> EngineResult<Option<ProposalRow>> {
        Ok(proposals::get_by_id(&self.db, proposal_id, account_id).await?)
    }

    /// Proposals for the account, optionally narrowed to one exact status.
    /// Pass `None` for every status.
    pub async fn list_proposals(
        &self,
        account_id: &str,
        status: Option<ProposalStatus>,
    ) -> EngineResult<Vec<ProposalRow>> {
        Ok(proposals::list_for_account(&self.db, account_id, status).await?)
    }

    /// How many proposals this pairing has auto-accepted since `since`.
    /// Pairing-scoped, not account-scoped: the cap is a property of the pairing.
    pub async fn count_auto_accepted_since(
        &self,
        pairing_id: &str,
        since: &str,
    ) -> EngineResult<i64> {
        Ok(proposals::count_auto_accepted_since(&self.db, pairing_id, since).await?)
    }
}
