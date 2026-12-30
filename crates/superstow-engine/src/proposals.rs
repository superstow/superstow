//! Proposal review operations — accept, reject, dismiss, undo. Each resolves a
//! proposal in a single transaction covering its domain writes plus the durable
//! event insert, then fans the event out live after commit.
//!
//! The event names the proposal and its new status, and nothing else (see
//! [`proposal_event`]): listeners re-read the queue. The resolved row each
//! operation returns is constructed in-memory from the same values written to
//! the row, so it is byte-identical to a re-read without the extra round-trip.

use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use superstow_db::{
    billing, bridges, notes,
    notes::NoteRow,
    ops,
    proposals::{self, ProposalRow},
    snapshots::{self, SnapshotRow},
    ProposalStatus,
};
use time::{format_description::well_known::Rfc3339, OffsetDateTime};

use crate::error::{EngineError, EngineResult};
use crate::events::EventBatch;
use crate::input::{ProposalAcceptInput, ProposalUndoInput};
use crate::ops::{build_op_rows, validate_ops, OpProvenance};
use crate::{now_iso, Engine};

/// Move a proposal to `to` with `proposals::update_status`, guarded on `from`,
/// the status the caller read inside its transaction. No row changed means
/// another write resolved the proposal first: a conflict, and the caller's
/// transaction is dropped unwritten.
pub(crate) async fn set_status_from(
    tx: &mut sqlx::Transaction<'static, sqlx::Sqlite>,
    proposal_id: &str,
    account_id: &str,
    from: ProposalStatus,
    to: ProposalStatus,
    resolved_at: Option<&str>,
    reason_ciphertext: Option<&str>,
) -> EngineResult<()> {
    let changed = proposals::update_status(
        &mut **tx,
        proposal_id,
        account_id,
        from,
        to,
        resolved_at,
        reason_ciphertext,
    )
    .await?;
    if !changed {
        return Err(EngineError::conflict(
            "proposal was resolved by another request",
            serde_json::json!({ "proposal_id": proposal_id }),
        ));
    }
    Ok(())
}

/// The proposal row as it stands after a status transition, built in-memory from
/// `base` with exactly the columns `proposals::update_status` writes. Matches a
/// post-write re-read (nothing else on the row changes during a resolve).
pub(crate) fn resolved_row(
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

/// How many resolved proposals one History read returns: the most recently
/// resolved, listed newest made first. The web app's History says so when it
/// has this many (`HISTORY_LIMIT` there), so the two change together.
pub const RESOLVED_LIST_LIMIT: i64 = 200;

/// Which slice of the review queue to read. `Resolved` means "any status other
/// than pending", at most `RESOLVED_LIST_LIMIT` of them. There is no "every
/// status": each resolved row holds a full sealed body, and is kept 30 days.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProposalStatusFilter {
    Pending,
    Resolved,
}

impl ProposalStatusFilter {
    /// Map a transport's optional `status` value onto the filter. Anything else,
    /// missing or unrecognised, is `None`, for the adapter to refuse: a guess
    /// would silently hide proposals, or read every body.
    pub fn from_query(status: Option<&str>) -> Option<Self> {
        match status {
            Some("pending") => Some(Self::Pending),
            Some("resolved") => Some(Self::Resolved),
            _ => None,
        }
    }
}

/// A proposal paired with the note it targets, plus the derived staleness
/// verdict — the shape the review queue reads.
///
/// Not a wire DTO (no serde, no wire field names): it is a read model composed
/// of `superstow_db` rows, so each adapter still projects its own transport
/// shape. It exists because the queue read is genuinely composite — resolving
/// targets per-proposal would be an N+1.
///
/// **What the adapter still owns**, since it is not represented here: the
/// hints-field shape (the HTTP wire emits `Some(vec)` for pending — even when
/// empty — and `None` for resolved, so emitting `Some` unconditionally would
/// flip `null` to `[]`).
#[derive(Debug, Clone)]
pub struct ProposalWithTarget {
    pub proposal: ProposalRow,
    /// The targeted note, when the proposal is pending and edits an existing
    /// note that still exists. `None` for new-note proposals, resolved ones, or
    /// a target that has since been purged.
    pub target: Option<NoteRow>,
    /// The target changed after the proposal was created, so the agent's read is
    /// stale. When the proposal records the snapshot the agent read
    /// (`base_snapshot_id`), staleness is that base's text against the text
    /// of the note's current head, as an accept checks it: exact, and blind
    /// to re-seals and metadata-only touches.
    /// Without a recorded base it falls back to the note's `updated_at`
    /// moving past the proposal's creation. Always `false` for resolved
    /// proposals, which carry no hints.
    ///
    /// Implies `target.is_some()` — prefer [`Self::stale_target`] over reading
    /// this alongside `target`, so callers don't re-derive the pairing.
    pub stale_read: bool,
}

impl ProposalWithTarget {
    /// The target note **only when it is stale** — the one combination a
    /// caller building a stale-read hint actually wants.
    ///
    /// `stale_read` and `target` encode four states but only three are
    /// reachable (stale-without-a-target is impossible, since staleness is
    /// derived from the target). This hands back the reachable pair directly so
    /// a caller can't accidentally write a guard that silently drops the hint if
    /// that derivation ever changes.
    pub(crate) fn stale_target(&self) -> Option<&NoteRow> {
        if self.stale_read {
            self.target.as_ref()
        } else {
            None
        }
    }

    /// The stale-read hint's payload, derived once here so every route that
    /// projects it names the same note and agrees on when the hint exists.
    pub fn stale_read_hint(&self) -> Option<StaleReadHint> {
        self.stale_target().map(|note| StaleReadHint {
            note_id: note.note_id.clone(),
        })
    }
}

/// The payload of a stale-read hint: the note the agent read. Where it lives
/// is sealed, so the server cannot say. The verdict itself (`stale_read`) is
/// the engine's; this carries only what a projection needs to say it.
#[derive(Debug, Clone)]
pub struct StaleReadHint {
    pub note_id: String,
}

/// Record a `note.updated` for a note whose head a proposal moved, inside the
/// caller's transaction, so the event exists only if the change does, and
/// queue it on `events`. No `origin`: every tab, the acting one included,
/// refreshes the note.
async fn note_updated(
    tx: &mut sqlx::Transaction<'static, sqlx::Sqlite>,
    events: &mut EventBatch,
    account_id: &str,
    note_id: &str,
    snapshot_id: Option<&str>,
    now: &str,
) -> EngineResult<()> {
    let payload = serde_json::to_string(&json!({
        "type": "note.updated",
        "note_id": note_id,
        "snapshot_id": snapshot_id,
        "origin": Value::Null,
    }))?;
    events
        .record(tx, account_id, "note.updated", payload, now)
        .await
}

/// A `proposal.created` or `proposal.resolved` event: which proposal, and its
/// status now. Ids only: listeners re-read the queue. The proposal's contents
/// are sealed, and the event ring is not the place to keep even those.
/// `bridge_id` says a bridge did this, and which: the app's notices and the
/// push notifications name it. A person's own accept, reject, dismiss or undo
/// carries none.
pub(crate) fn proposal_event(
    event_type: &str,
    bridge_id: Option<&str>,
    proposal: &ProposalRow,
) -> EngineResult<String> {
    let mut event = serde_json::Map::new();
    event.insert("type".into(), json!(event_type));
    if let Some(bridge_id) = bridge_id {
        event.insert("bridge_id".into(), json!(bridge_id));
    }
    event.insert(
        "proposal".into(),
        json!({ "proposal_id": proposal.proposal_id, "status": proposal.status }),
    );
    Ok(serde_json::to_string(&event)?)
}

/// The origin a proposal's agent leaves on a note it made: the same fields an
/// accepted edit stamps on its op.
fn origin_of(proposal: &ProposalRow) -> notes::NoteOrigin<'_> {
    notes::NoteOrigin {
        pairing_id: &proposal.pairing_id,
        model: proposal.model.as_deref(),
        prompt_hint: proposal.prompt_hint.as_deref(),
        session_id: proposal.session_id.as_deref(),
    }
}

/// Refuse to settle a move here. It is accepted and undone only in the batch that
/// moves the note (see [`crate::moves`]): here, an app from before moves would mark
/// it accepted, or write its body over the note's, and move nothing.
async fn refuse_move(
    tx: &mut sqlx::Transaction<'static, sqlx::Sqlite>,
    account_id: &str,
    proposal_id: &str,
) -> EngineResult<()> {
    if proposals::is_move(&mut **tx, proposal_id, account_id).await? {
        return Err(EngineError::invalid_input(
            "this proposal moves a note; reload the app to review it",
        ));
    }
    Ok(())
}

/// Refuse to undo a proposal sealed under a shared key that has moved on.
/// Reopened, it would look to the browser like a bridge kept on an old key,
/// which it never lands.
pub(crate) async fn ensure_key_has_not_moved(
    tx: &mut sqlx::Transaction<'static, sqlx::Sqlite>,
    account_id: &str,
    proposal_id: &str,
) -> EngineResult<()> {
    let seal = bridges::proposal_seal_key(&mut **tx, account_id, proposal_id).await?;
    if seal > 0 && seal < bridges::shared_key_version(&mut **tx, account_id).await? {
        return Err(EngineError::invalid_input(
            "the shared key has changed since this was proposed, so it cannot be undone. Edit the note instead",
        ));
    }
    Ok(())
}

/// Refuse to undo a person's accept made longer than ten seconds ago.
pub(crate) fn ensure_undo_window(resolved_at: &str) -> EngineResult<()> {
    let resolved = OffsetDateTime::parse(resolved_at, &Rfc3339)
        .map_err(|_| EngineError::invalid_input("invalid resolved_at timestamp"))?;
    if (OffsetDateTime::now_utc() - resolved).whole_seconds() > 10 {
        return Err(EngineError::invalid_input(
            "undo window has expired (10 seconds)",
        ));
    }
    Ok(())
}

/// Whether a note was made at or after a proposal: the one way the server can
/// tell a note made for the proposal from one that was there before it. A
/// time that does not parse counts as not.
fn made_since(note: &NoteRow, proposal: &ProposalRow) -> bool {
    let at = |s: &str| OffsetDateTime::parse(s, &Rfc3339).ok();
    match (at(&note.created_at), at(&proposal.created_at)) {
        (Some(made), Some(proposed)) => made >= proposed,
        _ => false,
    }
}

/// The note a new note's accept names, checked as far as the server can. The
/// browser derives its id from the content key, so the server cannot confirm
/// it is the proposal's note; it confirms what it can see: the note is this
/// account's, was made since the proposal, and has no origin yet. So an accept
/// can only mark a note with no origin, made after the proposal was filed, and
/// only once.
async fn check_accepted_note(
    tx: &mut sqlx::Transaction<'static, sqlx::Sqlite>,
    account_id: &str,
    proposal: &ProposalRow,
    note_id: &str,
) -> EngineResult<()> {
    crate::validation::validate_client_id(note_id, "note_id")?;
    let note = notes::get_by_id(&mut **tx, note_id, account_id)
        .await?
        .ok_or_else(|| EngineError::not_found("the note this accept names was not found"))?;
    if note.origin_pairing_id.is_some() {
        return Err(EngineError::invalid_input(
            "the note this accept names already has an origin",
        ));
    }
    if !made_since(&note, proposal) {
        return Err(EngineError::invalid_input(
            "the note this accept names was made before the proposal",
        ));
    }
    Ok(())
}

impl Engine {
    /// Accept a proposal: optionally apply the reviewer's edited ops (stamped
    /// with the proposal's agent provenance) and materialise a fresh head
    /// snapshot, then flip the proposal to `Accepted`. Emits `proposal.resolved`.
    /// A new-note proposal is accepted with no ops: the client seals and
    /// creates the note itself (it holds the key), then calls this to flip the
    /// proposal, naming that note in `note_id` so the proposal's agent origin is
    /// recorded on it here, in the same transaction. Ops on a new-note proposal
    /// are therefore refused, and so is a `note_id` on an edit.
    pub async fn accept_proposal(
        &self,
        account_id: &str,
        proposal_id: &str,
        input: ProposalAcceptInput,
    ) -> EngineResult<ProposalRow> {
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
            return Err(EngineError::ProposalSettled);
        }
        refuse_move(&mut tx, account_id, proposal_id).await?;

        if let Some(note_id) = &proposal.target_note_id {
            let note = notes::get_by_id(&mut *tx, note_id, account_id)
                .await?
                .ok_or_else(|| EngineError::not_found("target note not found"))?;

            // Conflict: the note's text changed after the proposal read it, or
            // after the head the reviewer merged it against when they name one.
            // A re-seal for a share or a rotation, or a rename, keeps the text.
            // A named head that is not this note's never matches, so it conflicts.
            let base = input
                .base_snapshot_id
                .as_deref()
                .or(proposal.base_snapshot_id.as_deref());
            let moved = match base {
                Some(base) => {
                    snapshots::body_moved_from(&mut *tx, account_id, note_id, base).await?
                }
                // No recorded base (rows from before the column): when the note
                // last changed is all there is.
                None => note.updated_at > proposal.created_at,
            };
            if moved {
                let current_head_op_id = ops::latest_for_note(&mut *tx, note_id, account_id)
                    .await?
                    .map(|(op_id, _)| op_id)
                    .unwrap_or_default();
                return Err(EngineError::conflict(
                    "target note has been updated since this proposal was created",
                    json!({
                        "current_head_op_id": current_head_op_id,
                        "changed_paragraphs": [],
                    }),
                ));
            }

            // The head an accept writes is a note body like any other, held to
            // the rules a direct save of the note is.
            if let Some(snap) = &input.materialized_snapshot {
                crate::validation::validate_client_id(
                    &snap.snapshot_id,
                    "materialized_snapshot.snapshot_id",
                )?;
                crate::sealed::validate_body("materialized_snapshot.payload", &snap.payload)?;
            }
            if let Some(ops_input) = &input.edited_ops {
                validate_ops("edited_ops", ops_input)?;
            }
        } else if input.edited_ops.as_ref().is_some_and(|v| !v.is_empty()) {
            return Err(EngineError::invalid_input(
                "edited_ops only apply to an edit; accept a new note by creating it first",
            ));
        }
        if let Some(note_id) = &input.note_id {
            if proposal.target_note_id.is_some() {
                return Err(EngineError::invalid_input(
                    "note_id only names the note a new note's accept made",
                ));
            }
            check_accepted_note(&mut tx, account_id, &proposal, note_id).await?;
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
                crate::sealed::require_seal_key(&mut tx, account_id, note_id, snap.seal_key)
                    .await?;
                // Charged as a save is, for what the new head adds over the one
                // it replaces, less what the accept frees: a waiting proposal
                // counts against storage and stops counting once accepted. So
                // only a net growth is refused on a full account.
                let head_len = snapshots::get_latest_for_note(&mut *tx, note_id, account_id)
                    .await?
                    .map_or(0, |head| head.payload.len() as i64);
                let freed =
                    billing::pending_proposal_bytes(&mut *tx, account_id, proposal_id).await?;
                self.check_storage(
                    &mut tx,
                    account_id,
                    snap.payload.len() as i64 - head_len - freed,
                )
                .await?;
                let snapshot_row = SnapshotRow {
                    snapshot_id: snap.snapshot_id.clone(),
                    note_id: note_id.to_string(),
                    payload: snap.payload.clone(),
                    nonce: String::new(),
                    associated_data: String::new(),
                    op_count: 0,
                    created_at: now.clone(),
                };
                snapshots::insert_from_agent(
                    &mut *tx,
                    &snapshot_row,
                    &proposal.pairing_id,
                    proposal.model.as_deref(),
                )
                .await?;
                notes::touch_updated_at(&mut *tx, note_id, account_id, &now).await?;
            }
        }
        // A new note's agent origin, recorded as the bridge's direct write
        // records it. Checked above under the same write lock, so the guard
        // here only fails if that check and this write ever drift apart.
        if let Some(note_id) = &input.note_id {
            if !notes::set_origin_if_unset(&mut *tx, note_id, account_id, &origin_of(&proposal))
                .await?
            {
                // Unreachable while the check above holds. Not a 409: the
                // browser reads a 409 as "settled" and would keep the note.
                return Err(EngineError::invalid_input(
                    "the note this accept names already has an origin",
                ));
            }
        }
        set_status_from(
            &mut tx,
            proposal_id,
            account_id,
            ProposalStatus::Pending,
            ProposalStatus::Accepted,
            Some(&now),
            None,
        )
        .await?;
        if let Some(note_id) = &input.note_id {
            proposals::set_created_note(&mut *tx, proposal_id, note_id).await?;
        }

        let updated = resolved_row(&proposal, ProposalStatus::Accepted, Some(now.clone()), None);
        let payload_str = proposal_event("proposal.resolved", None, &updated)?;
        let mut events = EventBatch::default();
        events
            .record(&mut tx, account_id, "proposal.resolved", payload_str, &now)
            .await?;
        // The target's body changed: other tabs and devices refresh it.
        if let (Some(note_id), Some(snap)) =
            (&proposal.target_note_id, &input.materialized_snapshot)
        {
            let head = Some(snap.snapshot_id.as_str());
            note_updated(&mut tx, &mut events, account_id, note_id, head, &now).await?;
        }
        // The new note now has an origin: other tabs and devices list it again.
        if let Some(note_id) = &input.note_id {
            note_updated(&mut tx, &mut events, account_id, note_id, None, &now).await?;
        }
        self.commit_and_emit(tx, account_id, events).await?;
        Ok(updated)
    }

    /// Reject a pending proposal (optionally recording a sealed reason). Emits
    /// `proposal.resolved`.
    pub async fn reject_proposal(
        &self,
        account_id: &str,
        proposal_id: &str,
        reason_ciphertext: Option<&str>,
    ) -> EngineResult<ProposalRow> {
        self.resolve_pending(
            account_id,
            proposal_id,
            ProposalStatus::Rejected,
            reason_ciphertext,
            "proposal.resolved",
        )
        .await
    }

    /// Dismiss a pending proposal (no reason). Emits `proposal.resolved`.
    pub async fn dismiss_proposal(
        &self,
        account_id: &str,
        proposal_id: &str,
    ) -> EngineResult<ProposalRow> {
        self.resolve_pending(
            account_id,
            proposal_id,
            ProposalStatus::Dismissed,
            None,
            "proposal.resolved",
        )
        .await
    }

    /// Shared body for the single-write resolves (reject/dismiss): flip a pending
    /// proposal to `status` and emit its resolution event in one transaction.
    async fn resolve_pending(
        &self,
        account_id: &str,
        proposal_id: &str,
        status: ProposalStatus,
        reason_ciphertext: Option<&str>,
        event_type: &str,
    ) -> EngineResult<ProposalRow> {
        // Read under the write lock, so an accept cannot land between the
        // status check and the update.
        let mut tx = self.begin().await?;
        let proposal = proposals::get_by_id(&mut *tx, proposal_id, account_id)
            .await?
            .ok_or_else(|| EngineError::not_found("proposal not found"))?;
        if proposal.status != ProposalStatus::Pending {
            return Err(EngineError::ProposalSettled);
        }

        let now = now_iso();

        set_status_from(
            &mut tx,
            proposal_id,
            account_id,
            ProposalStatus::Pending,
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
        let payload_str = proposal_event(event_type, None, &updated)?;
        let mut events = EventBatch::default();
        events
            .record(&mut tx, account_id, event_type, payload_str, &now)
            .await?;
        self.commit_and_emit(tx, account_id, events).await?;
        Ok(updated)
    }

    /// Undo a resolved proposal: reverse the ops/snapshot an accept materialised
    /// (by their shared resolve timestamp), restore the note's `updated_at`, and
    /// re-open the proposal as `Pending`. Emits `proposal.created`. Idempotent
    /// when already pending (returns it unchanged, no event). Auto-accepted
    /// new-note proposals cannot be undone this way (the note is a normal note
    /// now — delete it instead). Interactive accepts have a ten-second window.
    /// For a reviewed new note, `input.note_id` names the note its accept
    /// recorded an origin on, and the undo takes that origin off.
    pub async fn undo_proposal(
        &self,
        account_id: &str,
        proposal_id: &str,
        input: ProposalUndoInput,
    ) -> EngineResult<ProposalRow> {
        // Read under the write lock, so the status undo reverses is the one
        // it then guards on.
        let mut tx = self.begin().await?;
        let proposal = proposals::get_by_id(&mut *tx, proposal_id, account_id)
            .await?
            .ok_or_else(|| EngineError::not_found("proposal not found"))?;

        // Already pending is idempotent — no state change, no event.
        if proposal.status == ProposalStatus::Pending {
            return Ok(proposal);
        }
        if proposal.status == ProposalStatus::Accepted {
            refuse_move(&mut tx, account_id, proposal_id).await?;
        }

        // An auto-accepted *new* note is a normal note now; reversing it means
        // deleting that note, not re-queuing the proposal.
        if proposal.auto_accepted && proposal.target_note_id.is_none() {
            return Err(EngineError::invalid_input(
                "this auto-accepted note is a normal note now — delete it from the vault to remove it",
            ));
        }

        ensure_key_has_not_moved(&mut tx, account_id, proposal_id).await?;

        let resolved_at = proposal
            .resolved_at
            .as_deref()
            .ok_or_else(|| EngineError::invalid_input("proposal has no resolved_at timestamp"))?;

        // An undo deletes the snapshot the accept wrote. A save, or a share or
        // un-share, since has carried that text into a newer head, which the undo
        // would leave: it would report success and change nothing.
        if proposal.status == ProposalStatus::Accepted {
            if let Some(note_id) = &proposal.target_note_id {
                if snapshots::written_after(&mut *tx, account_id, note_id, resolved_at).await? {
                    return Err(EngineError::invalid_input(
                        "the note has changed since this was accepted (it was saved, or its sharing changed), so it cannot be undone. Edit the note instead",
                    ));
                }
            }
        }

        // The ten-second undo window applies only to interactive accepts;
        // auto-accepts had no human present, so the wall-clock window is
        // meaningless there (they stay reversible from History until they
        // are deleted, 30 days on).
        if !proposal.auto_accepted {
            ensure_undo_window(resolved_at)?;
        }

        let now = now_iso();

        // Recorded before the reopened proposal's own event but sent after it.
        let mut restored = EventBatch::default();
        // A new note's accept recorded the proposal's origin on the note the
        // browser named; the undo takes it off, so the note reads as it did
        // before and a later accept of the reopened proposal can record it
        // again. Only that exact origin, on a note made since the proposal, and
        // nothing at all when the note has another or none.
        if proposal.status == ProposalStatus::Accepted && proposal.target_note_id.is_none() {
            if let Some(note_id) = &input.note_id {
                let made = notes::get_by_id(&mut *tx, note_id, account_id).await?;
                if made.is_some_and(|note| made_since(&note, &proposal))
                    && notes::clear_origin_if(&mut *tx, note_id, account_id, &origin_of(&proposal))
                        .await?
                {
                    note_updated(&mut tx, &mut restored, account_id, note_id, None, &now).await?;
                }
            }
        }
        // Reverse the accept's ops + materialised snapshot (both stamped with
        // `resolved_at`) so reads revert together, then restore `updated_at` to
        // the latest surviving op/snapshot.
        if proposal.status == ProposalStatus::Accepted {
            if let Some(note_id) = &proposal.target_note_id {
                ops::delete_for_note_at(&mut *tx, note_id, account_id, resolved_at).await?;
                snapshots::delete_for_note_at(&mut *tx, note_id, account_id, resolved_at).await?;

                let latest_op = ops::latest_for_note(&mut *tx, note_id, account_id).await?;
                let snap = snapshots::get_latest_for_note(&mut *tx, note_id, account_id).await?;
                let snap_at = snap.as_ref().map(|s| s.created_at.as_str()).unwrap_or("");
                let op_at = latest_op.as_ref().map(|(_, at)| at.as_str()).unwrap_or("");
                let restored_at = if op_at > snap_at { op_at } else { snap_at };
                if !restored_at.is_empty() {
                    notes::touch_updated_at(&mut *tx, note_id, account_id, restored_at).await?;
                }
                // The head went back: other tabs and devices refresh it.
                let head = snap.as_ref().map(|s| s.snapshot_id.as_str());
                note_updated(&mut tx, &mut restored, account_id, note_id, head, &now).await?;
            }
        }
        set_status_from(
            &mut tx,
            proposal_id,
            account_id,
            proposal.status,
            ProposalStatus::Pending,
            None,
            None,
        )
        .await?;

        let updated = resolved_row(&proposal, ProposalStatus::Pending, None, None);
        let payload_str = proposal_event("proposal.created", None, &updated)?;
        let mut events = EventBatch::default();
        events
            .record(&mut tx, account_id, "proposal.created", payload_str, &now)
            .await?;
        events.append(restored);
        self.commit_and_emit(tx, account_id, events).await?;
        Ok(updated)
    }

    /* ───────────────────────────── reads ───────────────────────────── */

    /// Read the review queue: proposals for the account, narrowed by
    /// `filter`, each paired with its target note and a staleness verdict.
    ///
    /// Moved from the HTTP handler verbatim, including the shape that matters
    /// for cost: target notes are collected into a set and fetched in ONE batch
    /// query, never per-proposal. Targets are resolved only for pending
    /// proposals — resolved ones carry no hints — so `target`/`stale_read` are
    /// always empty/false for them.
    pub async fn list_proposals_with_targets(
        &self,
        account_id: &str,
        filter: ProposalStatusFilter,
    ) -> EngineResult<Vec<ProposalWithTarget>> {
        // In SQL, so a pending list costs what is pending, not the account's whole
        // history: a resolved proposal is kept for 30 days, and each holds a full body.
        let filtered: Vec<ProposalRow> = match filter {
            ProposalStatusFilter::Pending => {
                proposals::list_for_account(&self.db, account_id, Some(ProposalStatus::Pending))
                    .await?
            }
            ProposalStatusFilter::Resolved => {
                proposals::list_resolved(&self.db, account_id, RESOLVED_LIST_LIMIT).await?
            }
        };

        // One batched lookup for every distinct pending target — not an N+1.
        let target_ids: Vec<&str> = filtered
            .iter()
            .filter(|r| r.status == ProposalStatus::Pending)
            .filter_map(|r| r.target_note_id.as_deref())
            .collect::<HashSet<_>>()
            .into_iter()
            .collect();
        let targets: HashMap<String, NoteRow> = self
            .get_notes_by_ids(account_id, &target_ids)
            .await?
            .into_iter()
            .map(|n| (n.note_id.clone(), n))
            .collect();

        // One batched lookup of the text every target's head holds, and one of
        // the text each recorded base holds. When a proposal records the
        // snapshot the agent read (the bridge's propose path captures it),
        // staleness is exact: the note's head holds other text than the base
        // the agent read, which is what an accept checks. A content change
        // always materialises a snapshot with new text, so this cannot miss
        // an edit; a re-seal for a share or a rotation keeps the text, and a
        // metadata-only touch (frontmatter fix by reconcile) does not move
        // the head, so neither cries wolf the way a snapshot id or an
        // `updated_at` comparison does.
        let target_ids_for_heads: Vec<&str> = targets.keys().map(String::as_str).collect();
        let head_bodies =
            snapshots::latest_body_ids(&self.db, account_id, &target_ids_for_heads).await?;
        let bases: Vec<&str> = filtered
            .iter()
            .filter(|r| r.status == ProposalStatus::Pending)
            .filter_map(|r| r.base_snapshot_id.as_deref())
            .collect::<HashSet<_>>()
            .into_iter()
            .collect();
        let base_bodies = snapshots::body_ids(&self.db, account_id, &bases).await?;

        Ok(filtered
            .into_iter()
            .map(|proposal| {
                let target = if proposal.status == ProposalStatus::Pending {
                    proposal
                        .target_note_id
                        .as_deref()
                        .and_then(|id| targets.get(id))
                        .cloned()
                } else {
                    None
                };
                let stale_read = match (proposal.base_snapshot_id.as_deref(), target.as_ref()) {
                    // The agent named the version it read: compare its text
                    // with the note's current head's. A base of another note
                    // is its own text, as an accept reads it. A missing head
                    // snapshot for a note that exists is itself evidence of
                    // something having changed: warn rather than hide.
                    (Some(base), Some(note)) => {
                        let read = base_bodies
                            .get(base)
                            .filter(|b| b.note_id == note.note_id)
                            .map_or(base, |b| b.body.as_str());
                        head_bodies
                            .get(&note.note_id)
                            .is_none_or(|head| head != read)
                    }
                    // No recorded base (new-note proposals, or rows that
                    // predate the column): the creation timestamp is all
                    // there is, and a note touched since may have moved.
                    (None, Some(note)) => note.updated_at > proposal.created_at,
                    _ => false,
                };
                ProposalWithTarget {
                    proposal,
                    target,
                    stale_read,
                }
            })
            .collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use superstow_crypto::{new_note_id, new_proposal_id};
    use superstow_db::{
        accounts::{self, AccountRow},
        pairings,
        pool::test_pool,
        AccountStatus,
    };

    const ACCOUNT: &str = "ACRN-QUEUE-TEST-0001";
    const EARLY: &str = "2026-07-21T10:00:00Z";
    const LATE: &str = "2026-07-21T12:00:00Z";

    async fn queue_fixture() -> Engine {
        queue_fixture_on(test_pool().await).await
    }

    async fn queue_fixture_on(db: superstow_db::DbPool) -> Engine {
        let engine = Engine::without_sink(db);
        accounts::insert(
            &engine.db,
            &AccountRow {
                account_id: ACCOUNT.into(),
                passphrase_hash: "h".into(),
                kdf_params: "{}".into(),
                status: AccountStatus::Active,
                paid_through_at: None,
                last_login_at: None,
                created_at: EARLY.into(),
            },
        )
        .await
        .unwrap();
        // proposals.pairing_id carries an FK onto mcp_pairings.
        pairings::insert_for_tests(&engine.db, "pair-q", ACCOUNT, EARLY)
            .await
            .unwrap();
        engine
    }

    async fn insert_note(engine: &Engine, note_id: &str, updated_at: &str) {
        notes::insert(
            &engine.db,
            &NoteRow {
                note_id: note_id.into(),
                account_id: ACCOUNT.into(),
                created_at: EARLY.into(),
                updated_at: updated_at.into(),
                deleted_at: None,
                origin_pairing_id: None,
                origin_model: None,
                origin_prompt_hint: None,
                origin_session_id: None,
            },
        )
        .await
        .unwrap();
    }

    async fn insert_proposal(
        engine: &Engine,
        target: Option<&str>,
        status: ProposalStatus,
        created_at: &str,
    ) -> String {
        insert_proposal_with_base(engine, target, status, created_at, None).await
    }

    async fn insert_proposal_with_base(
        engine: &Engine,
        target: Option<&str>,
        status: ProposalStatus,
        created_at: &str,
        base_snapshot_id: Option<&str>,
    ) -> String {
        let id = new_proposal_id();
        proposals::insert(
            &engine.db,
            &ProposalRow {
                proposal_id: id.clone(),
                account_id: ACCOUNT.into(),
                target_note_id: target.map(str::to_string),
                pairing_id: "pair-q".into(),
                body_ciphertext: "c".into(),
                nonce: String::new(),
                associated_data: String::new(),
                status,
                resolution_reason_ciphertext: None,
                created_at: created_at.into(),
                resolved_at: None,
                auto_accepted: false,
                model: None,
                prompt_hint: None,
                session_id: None,
                base_snapshot_id: base_snapshot_id.map(str::to_string),
            },
        )
        .await
        .unwrap();
        id
    }

    /// A content snapshot for `note_id`, as every content mutation leaves
    /// behind one. `created_at` orders it against the note's other snapshots.
    async fn insert_snapshot(engine: &Engine, note_id: &str, snapshot_id: &str, created_at: &str) {
        snapshots::insert(
            &engine.db,
            &SnapshotRow {
                snapshot_id: snapshot_id.into(),
                note_id: note_id.into(),
                payload: "p".into(),
                nonce: String::new(),
                associated_data: String::new(),
                op_count: 0,
                created_at: created_at.into(),
            },
        )
        .await
        .unwrap();
    }

    /// One after the other: the reject reads `accepted` and is refused. The
    /// race the guard exists for is in the next test.
    #[tokio::test]
    async fn reject_after_accept_is_refused_and_keeps_accepted() {
        let engine = queue_fixture().await;
        insert_note(&engine, "note-r", EARLY).await;
        let id = insert_proposal(&engine, Some("note-r"), ProposalStatus::Pending, LATE).await;
        let input: ProposalAcceptInput = serde_json::from_value(serde_json::json!({})).unwrap();
        engine.accept_proposal(ACCOUNT, &id, input).await.unwrap();
        let accepted = proposals::get_by_id(&engine.db, &id, ACCOUNT)
            .await
            .unwrap()
            .unwrap();

        let err = engine
            .reject_proposal(ACCOUNT, &id, None)
            .await
            .unwrap_err();
        assert!(
            matches!(
                err,
                EngineError::ProposalSettled | EngineError::Conflict { .. }
            ),
            "{err:?}"
        );
        let got = proposals::get_by_id(&engine.db, &id, ACCOUNT)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(got.status, ProposalStatus::Accepted);
        assert_eq!(got.resolved_at, accepted.resolved_at);
    }

    /// A reject that started before an accept committed must not overwrite it.
    /// File-backed pool with several connections (WAL), as the server runs:
    /// one connection holds the write lock while the reject starts, then
    /// accepts the proposal and commits; only then can the reject write.
    #[tokio::test]
    async fn a_reject_waiting_behind_an_accept_does_not_overwrite_it() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("race.db");
        let db = superstow_db::connect(&format!("sqlite://{}", path.display()))
            .await
            .unwrap();
        superstow_db::run_migrations(&db).await.unwrap();
        let engine = queue_fixture_on(db.clone()).await;
        insert_note(&engine, "note-w", EARLY).await;
        let id = insert_proposal(&engine, Some("note-w"), ProposalStatus::Pending, LATE).await;

        let mut accept = db.acquire().await.unwrap();
        sqlx::query("BEGIN IMMEDIATE")
            .execute(&mut *accept)
            .await
            .unwrap();
        let reject = {
            let (engine, id) = (engine.clone(), id.clone());
            tokio::spawn(async move { engine.reject_proposal(ACCOUNT, &id, None).await })
        };
        // Let the reject get as far as the write lock. If it is slower than
        // this it reads `accepted` anyway: the test can only get weaker.
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
        sqlx::query("UPDATE proposals SET status = ?, resolved_at = ? WHERE proposal_id = ?")
            .bind(ProposalStatus::Accepted)
            .bind(LATE)
            .bind(&id)
            .execute(&mut *accept)
            .await
            .unwrap();
        sqlx::query("COMMIT").execute(&mut *accept).await.unwrap();
        drop(accept);

        let result = reject.await.unwrap();
        let got = proposals::get_by_id(&db, &id, ACCOUNT)
            .await
            .unwrap()
            .unwrap();
        db.close().await;
        assert!(
            matches!(
                result,
                Err(EngineError::ProposalSettled | EngineError::Conflict { .. })
            ),
            "the reject must be refused as not pending or as a conflict, got {result:?}"
        );
        assert_eq!(got.status, ProposalStatus::Accepted);
        assert_eq!(got.resolved_at.as_deref(), Some(LATE));
    }

    #[tokio::test]
    async fn filter_splits_pending_from_resolved() {
        let engine = queue_fixture().await;
        insert_proposal(&engine, None, ProposalStatus::Pending, EARLY).await;
        insert_proposal(&engine, None, ProposalStatus::Accepted, EARLY).await;
        insert_proposal(&engine, None, ProposalStatus::Rejected, EARLY).await;

        let pending = engine
            .list_proposals_with_targets(ACCOUNT, ProposalStatusFilter::Pending)
            .await
            .unwrap();
        assert_eq!(pending.len(), 1);

        // "Resolved" is every non-pending status, not just Accepted.
        let resolved = engine
            .list_proposals_with_targets(ACCOUNT, ProposalStatusFilter::Resolved)
            .await
            .unwrap();
        assert_eq!(resolved.len(), 2);
    }

    #[test]
    fn a_status_the_queue_does_not_know_reads_nothing() {
        for status in [None, Some(""), Some("PENDING"), Some("all")] {
            assert_eq!(ProposalStatusFilter::from_query(status), None, "{status:?}");
        }
    }

    /// Overwrite a text column with invalid UTF-8, which cannot decode, so any
    /// query that reads the row fails. Stands in for the cost being asserted:
    /// these rows hold whole note bodies, and a read of one is what must not happen.
    async fn poison(engine: &Engine, table: &str, column: &str, id_column: &str, id: &str) {
        sqlx::query(&format!(
            "UPDATE {table} SET {column} = CAST(x'ff' AS TEXT) WHERE {id_column} = ?"
        ))
        .bind(id)
        .execute(&engine.db)
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn the_pending_list_never_reads_a_resolved_row() {
        let engine = queue_fixture().await;
        let pending = insert_proposal(&engine, None, ProposalStatus::Pending, EARLY).await;
        for status in [
            ProposalStatus::Accepted,
            ProposalStatus::Rejected,
            ProposalStatus::Dismissed,
        ] {
            let id = insert_proposal(&engine, None, status, EARLY).await;
            poison(&engine, "proposals", "body_ciphertext", "proposal_id", &id).await;
        }

        let listed = engine
            .list_proposals_with_targets(ACCOUNT, ProposalStatusFilter::Pending)
            .await
            .unwrap();

        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].proposal.proposal_id, pending);
    }

    #[tokio::test]
    async fn the_resolved_list_is_limited_and_newest_first() {
        let engine = queue_fixture().await;
        insert_proposal(&engine, None, ProposalStatus::Pending, LATE).await;
        // Past the limit, oldest first, so a list that did not sort would show them.
        let mut newest_first = Vec::new();
        for i in 0..RESOLVED_LIST_LIMIT + 3 {
            let at = format!("2026-07-21T11:{:02}:{:02}Z", i / 60, i % 60);
            newest_first.insert(
                0,
                insert_proposal(&engine, None, ProposalStatus::Rejected, &at).await,
            );
        }
        // Rows past the limit hold bodies too, and those must not be read either.
        for dropped in &newest_first[RESOLVED_LIST_LIMIT as usize..] {
            poison(
                &engine,
                "proposals",
                "body_ciphertext",
                "proposal_id",
                dropped,
            )
            .await;
        }

        let listed = engine
            .list_proposals_with_targets(ACCOUNT, ProposalStatusFilter::Resolved)
            .await
            .unwrap();

        let ids: Vec<&str> = listed
            .iter()
            .map(|p| p.proposal.proposal_id.as_str())
            .collect();
        assert_eq!(ids.len(), RESOLVED_LIST_LIMIT as usize);
        assert_eq!(ids, newest_first[..RESOLVED_LIST_LIMIT as usize]);
    }

    async fn insert_op(engine: &Engine, op_id: &str, note_id: &str, created_at: &str) {
        ops::insert_batch(
            &engine.db,
            &[superstow_db::ops::OpRow {
                op_id: op_id.into(),
                note_id: note_id.into(),
                account_id: ACCOUNT.into(),
                kind: "replace_body".into(),
                payload_ciphertext: "c".into(),
                nonce: String::new(),
                associated_data: String::new(),
                created_at: created_at.into(),
                pairing_id: None,
                model: None,
                prompt_hint: None,
                session_id: None,
            }],
        )
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn the_accept_conflict_names_the_head_op_without_reading_history() {
        let engine = queue_fixture().await;
        insert_note(&engine, "note-c", LATE).await;
        insert_op(&engine, "op-old", "note-c", EARLY).await;
        insert_op(&engine, "op-new", "note-c", LATE).await;
        poison(&engine, "ops", "payload_ciphertext", "op_id", "op-old").await;
        poison(&engine, "ops", "payload_ciphertext", "op_id", "op-new").await;
        let id = insert_proposal(&engine, Some("note-c"), ProposalStatus::Pending, EARLY).await;

        let err = engine
            .accept_proposal(ACCOUNT, &id, ProposalAcceptInput::default())
            .await
            .unwrap_err();

        let EngineError::Conflict { details, .. } = err else {
            panic!("expected a conflict, got {err:?}");
        };
        assert_eq!(details["current_head_op_id"], "op-new");
    }

    #[tokio::test]
    async fn undo_restores_the_time_without_reading_history() {
        let engine = queue_fixture().await;
        let accepted_at = now_iso();
        insert_note(&engine, "note-u", &accepted_at).await;
        insert_op(&engine, "op-kept", "note-u", LATE).await;
        insert_op(&engine, "op-undone", "note-u", &accepted_at).await;
        poison(&engine, "ops", "payload_ciphertext", "op_id", "op-kept").await;
        let id = insert_proposal(&engine, Some("note-u"), ProposalStatus::Pending, EARLY).await;
        proposals::update_status(
            &engine.db,
            &id,
            ACCOUNT,
            ProposalStatus::Pending,
            ProposalStatus::Accepted,
            Some(&accepted_at),
            None,
        )
        .await
        .unwrap();

        engine
            .undo_proposal(ACCOUNT, &id, Default::default())
            .await
            .unwrap();

        let note = notes::get_by_id(&engine.db, "note-u", ACCOUNT)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(note.updated_at, LATE);
    }

    #[tokio::test]
    async fn stale_read_is_set_when_the_target_moved_on() {
        let engine = queue_fixture().await;
        let fresh = new_note_id();
        let moved = new_note_id();
        // `fresh` last changed before its proposal; `moved` changed after.
        insert_note(&engine, &fresh, EARLY).await;
        insert_note(&engine, &moved, LATE).await;
        insert_proposal(&engine, Some(&fresh), ProposalStatus::Pending, LATE).await;
        insert_proposal(&engine, Some(&moved), ProposalStatus::Pending, EARLY).await;

        let queue = engine
            .list_proposals_with_targets(ACCOUNT, ProposalStatusFilter::Pending)
            .await
            .unwrap();
        assert_eq!(queue.len(), 2);
        for item in queue {
            let target = item.target.expect("pending edit resolves its target");
            if target.note_id == moved {
                assert!(item.stale_read, "target updated after the proposal");
            } else {
                assert!(!item.stale_read, "target untouched since the proposal");
            }
        }
    }

    #[tokio::test]
    async fn resolved_proposals_resolve_no_target() {
        let engine = queue_fixture().await;
        let note = new_note_id();
        insert_note(&engine, &note, LATE).await;
        insert_proposal(&engine, Some(&note), ProposalStatus::Accepted, EARLY).await;

        let resolved = engine
            .list_proposals_with_targets(ACCOUNT, ProposalStatusFilter::Resolved)
            .await
            .unwrap();
        // Resolved proposals carry no hints, so their target is never resolved
        // and staleness stays false even though the note is newer.
        assert!(resolved[0].target.is_none());
        assert!(!resolved[0].stale_read);
    }

    #[tokio::test]
    async fn a_purged_target_leaves_the_proposal_without_one() {
        let engine = queue_fixture().await;
        insert_proposal(&engine, Some("note_gone"), ProposalStatus::Pending, EARLY).await;
        let queue = engine
            .list_proposals_with_targets(ACCOUNT, ProposalStatusFilter::Pending)
            .await
            .unwrap();
        assert_eq!(queue.len(), 1);
        assert!(queue[0].target.is_none());
        assert!(!queue[0].stale_read);
    }

    #[tokio::test]
    async fn staleness_is_strict_equal_timestamps_are_not_stale() {
        // A note last touched at the exact instant the proposal was created is
        // NOT stale; an accidental `>=` would silently flag every fresh edit.
        let engine = queue_fixture().await;
        let note = new_note_id();
        insert_note(&engine, &note, EARLY).await;
        insert_proposal(&engine, Some(&note), ProposalStatus::Pending, EARLY).await;

        let queue = engine
            .list_proposals_with_targets(ACCOUNT, ProposalStatusFilter::Pending)
            .await
            .unwrap();
        assert!(!queue[0].stale_read);
    }

    #[tokio::test]
    async fn a_recorded_base_snapshot_makes_staleness_exact() {
        // The bridge's propose path records the snapshot the agent read. Staleness is
        // then that base against the note's current head -- so an edit AFTER
        // the read is stale even though the note's updated_at predates the
        // proposal (the host clock says one thing, the content another), and
        // a metadata-only touch that moved updated_at but not the head does
        // NOT flag.
        let engine = queue_fixture().await;
        let moved_since_read = new_note_id();
        let metadata_touch_only = new_note_id();
        let still_current = new_note_id();
        insert_note(&engine, &moved_since_read, LATE).await;
        insert_note(&engine, &metadata_touch_only, LATE).await;
        insert_note(&engine, &still_current, LATE).await;
        // Heads at the time the agent read.
        insert_snapshot(&engine, &moved_since_read, "snap_base_moved", EARLY).await;
        insert_snapshot(&engine, &metadata_touch_only, "snap_base_touch", EARLY).await;
        insert_snapshot(&engine, &still_current, "snap_base_current", EARLY).await;
        // Content moved on for one note after the read.
        insert_snapshot(&engine, &moved_since_read, "snap_head_moved", LATE).await;

        insert_proposal_with_base(
            &engine,
            Some(&moved_since_read),
            ProposalStatus::Pending,
            LATE,
            Some("snap_base_moved"),
        )
        .await;
        insert_proposal_with_base(
            &engine,
            Some(&metadata_touch_only),
            ProposalStatus::Pending,
            LATE,
            Some("snap_base_touch"),
        )
        .await;
        insert_proposal_with_base(
            &engine,
            Some(&still_current),
            ProposalStatus::Pending,
            LATE,
            Some("snap_base_current"),
        )
        .await;

        let queue = engine
            .list_proposals_with_targets(ACCOUNT, ProposalStatusFilter::Pending)
            .await
            .unwrap();
        assert_eq!(queue.len(), 3);
        for item in &queue {
            let target = item.target.as_ref().unwrap().note_id.clone();
            if target == moved_since_read {
                assert!(item.stale_read, "head moved past the base the agent read");
            } else {
                assert!(!item.stale_read, "head still equals the base");
            }
        }
    }

    /// A re-seal of `of` for `note_id`: the same text under another key, as a
    /// share, an un-share or a rotation writes.
    async fn insert_reseal(engine: &Engine, note_id: &str, snapshot_id: &str, of: &str, at: &str) {
        snapshots::insert_reseal(
            &engine.db,
            &SnapshotRow {
                snapshot_id: snapshot_id.into(),
                note_id: note_id.into(),
                payload: "p".into(),
                nonce: String::new(),
                associated_data: String::new(),
                op_count: 0,
                created_at: at.into(),
            },
            of,
        )
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn a_re_seal_keeps_the_agents_read_current() {
        // A re-seal moves the head and not the text, so the queue says what an
        // accept finds: the agent read the text the note still holds. Either
        // way round: the head re-sealed after the read, or the agent read a
        // re-seal of the text the head holds. An edit on top still counts.
        const MID: &str = "2026-07-21T11:00:00Z";
        let engine = queue_fixture().await;
        let resealed_after = new_note_id();
        let read_a_reseal = new_note_id();
        let edited_after = new_note_id();
        for id in [&resealed_after, &read_a_reseal, &edited_after] {
            insert_note(&engine, id, LATE).await;
        }
        // Read at `snap_a1`, then re-sealed twice (a chain names one text).
        insert_snapshot(&engine, &resealed_after, "snap_a1", EARLY).await;
        insert_reseal(&engine, &resealed_after, "snap_a2", "snap_a1", MID).await;
        insert_reseal(&engine, &resealed_after, "snap_a3", "snap_a2", LATE).await;
        // Read at the re-seal `snap_b2`; the head is another re-seal of its text.
        insert_snapshot(&engine, &read_a_reseal, "snap_b1", EARLY).await;
        insert_reseal(&engine, &read_a_reseal, "snap_b2", "snap_b1", MID).await;
        insert_reseal(&engine, &read_a_reseal, "snap_b3", "snap_b2", LATE).await;
        // Read at the re-seal `snap_c2`, then edited.
        insert_snapshot(&engine, &edited_after, "snap_c1", EARLY).await;
        insert_reseal(&engine, &edited_after, "snap_c2", "snap_c1", MID).await;
        insert_snapshot(&engine, &edited_after, "snap_c3", LATE).await;
        for (note, base) in [
            (&resealed_after, "snap_a1"),
            (&read_a_reseal, "snap_b2"),
            (&edited_after, "snap_c2"),
        ] {
            insert_proposal_with_base(
                &engine,
                Some(note),
                ProposalStatus::Pending,
                LATE,
                Some(base),
            )
            .await;
        }

        let queue = engine
            .list_proposals_with_targets(ACCOUNT, ProposalStatusFilter::Pending)
            .await
            .unwrap();
        assert_eq!(queue.len(), 3);
        for item in &queue {
            let target = item.target.as_ref().unwrap().note_id.clone();
            assert_eq!(item.stale_read, target == edited_after, "{target}");
        }
    }

    #[tokio::test]
    async fn a_base_from_another_note_is_not_its_text() {
        // A base names a snapshot of the target or it names nothing the
        // target holds, as an accept reads it.
        let engine = queue_fixture().await;
        let target = new_note_id();
        let other = new_note_id();
        insert_note(&engine, &target, LATE).await;
        insert_note(&engine, &other, LATE).await;
        insert_snapshot(&engine, &target, "snap_t1", EARLY).await;
        insert_reseal(&engine, &other, "snap_o1", "snap_t1", LATE).await;
        insert_proposal_with_base(
            &engine,
            Some(&target),
            ProposalStatus::Pending,
            LATE,
            Some("snap_o1"),
        )
        .await;

        let queue = engine
            .list_proposals_with_targets(ACCOUNT, ProposalStatusFilter::Pending)
            .await
            .unwrap();
        assert!(queue[0].stale_read);
    }

    #[tokio::test]
    async fn a_base_whose_note_lost_its_snapshots_counts_as_stale() {
        // A target that exists but has no head snapshot at all is not
        // evidence of freshness -- warn rather than hide.
        let engine = queue_fixture().await;
        let note = new_note_id();
        insert_note(&engine, &note, LATE).await;
        insert_proposal_with_base(
            &engine,
            Some(&note),
            ProposalStatus::Pending,
            LATE,
            Some("snap_gone"),
        )
        .await;

        let queue = engine
            .list_proposals_with_targets(ACCOUNT, ProposalStatusFilter::Pending)
            .await
            .unwrap();
        assert!(queue[0].stale_read);
    }

    #[tokio::test]
    async fn two_proposals_can_share_one_target() {
        // The case the HashSet dedup and the per-proposal clone exist for.
        let engine = queue_fixture().await;
        let note = new_note_id();
        insert_note(&engine, &note, LATE).await;
        insert_proposal(&engine, Some(&note), ProposalStatus::Pending, EARLY).await;
        insert_proposal(&engine, Some(&note), ProposalStatus::Pending, EARLY).await;

        let queue = engine
            .list_proposals_with_targets(ACCOUNT, ProposalStatusFilter::Pending)
            .await
            .unwrap();
        assert_eq!(queue.len(), 2);
        // Both resolve the same target independently, and both see it as stale.
        for item in &queue {
            assert_eq!(item.target.as_ref().unwrap().note_id, note);
            assert!(item.stale_read);
        }
    }

    #[tokio::test]
    async fn a_new_note_proposal_has_no_target() {
        let engine = queue_fixture().await;
        insert_proposal(&engine, None, ProposalStatus::Pending, EARLY).await;
        let queue = engine
            .list_proposals_with_targets(ACCOUNT, ProposalStatusFilter::Pending)
            .await
            .unwrap();
        assert!(queue[0].target.is_none());
        assert!(!queue[0].stale_read);
    }

    /* ── a reviewed new note's origin ── */

    const MODEL: &str = "claude-test";
    const HINT: &str = "asked to file the notes";
    const SESSION: &str = "sess-1";

    /// A new-note proposal from `pair-q`, saying which model and run made it.
    async fn insert_agent_proposal(engine: &Engine, created_at: &str) -> String {
        let id = insert_proposal(engine, None, ProposalStatus::Pending, created_at).await;
        sqlx::query(
            "UPDATE proposals SET model = ?, prompt_hint = ?, session_id = ? WHERE proposal_id = ?",
        )
        .bind(MODEL)
        .bind(HINT)
        .bind(SESSION)
        .bind(&id)
        .execute(&engine.db)
        .await
        .unwrap();
        id
    }

    /// A note made at `created_at` in `account`, with the origin given, if any.
    async fn insert_made_note(
        engine: &Engine,
        account: &str,
        note_id: &str,
        created_at: &str,
        origin: Option<&str>,
    ) {
        notes::insert(
            &engine.db,
            &NoteRow {
                note_id: note_id.into(),
                account_id: account.into(),
                created_at: created_at.into(),
                updated_at: created_at.into(),
                deleted_at: None,
                origin_pairing_id: origin.map(str::to_string),
                origin_model: None,
                origin_prompt_hint: None,
                origin_session_id: None,
            },
        )
        .await
        .unwrap();
    }

    fn accept_naming(note_id: &str) -> ProposalAcceptInput {
        ProposalAcceptInput {
            note_id: Some(note_id.into()),
            ..Default::default()
        }
    }

    async fn origin_on(engine: &Engine, account: &str, note_id: &str) -> [Option<String>; 4] {
        let n = notes::get_by_id(&engine.db, note_id, account)
            .await
            .unwrap()
            .unwrap();
        [
            n.origin_pairing_id,
            n.origin_model,
            n.origin_prompt_hint,
            n.origin_session_id,
        ]
    }

    fn the_proposals_origin() -> [Option<String>; 4] {
        [
            Some("pair-q".into()),
            Some(MODEL.into()),
            Some(HINT.into()),
            Some(SESSION.into()),
        ]
    }

    async fn status_of(engine: &Engine, id: &str) -> ProposalStatus {
        proposals::get_by_id(&engine.db, id, ACCOUNT)
            .await
            .unwrap()
            .unwrap()
            .status
    }

    #[tokio::test]
    async fn accepting_a_new_note_records_the_proposals_origin_on_it() {
        let engine = queue_fixture().await;
        let id = insert_agent_proposal(&engine, EARLY).await;
        // The browser makes the note, then accepts naming it.
        insert_made_note(&engine, ACCOUNT, "note-made", LATE, None).await;

        engine
            .accept_proposal(ACCOUNT, &id, accept_naming("note-made"))
            .await
            .unwrap();

        assert_eq!(
            origin_on(&engine, ACCOUNT, "note-made").await,
            the_proposals_origin()
        );
        assert_eq!(status_of(&engine, &id).await, ProposalStatus::Accepted);
    }

    #[tokio::test]
    async fn a_new_note_accept_tells_other_tabs_the_note_changed() {
        let engine = queue_fixture().await;
        let id = insert_agent_proposal(&engine, EARLY).await;
        insert_made_note(&engine, ACCOUNT, "note-made", LATE, None).await;

        engine
            .accept_proposal(ACCOUNT, &id, accept_naming("note-made"))
            .await
            .unwrap();

        let payloads: Vec<String> =
            sqlx::query_scalar("SELECT payload FROM events WHERE account_id = ? ORDER BY event_id")
                .bind(ACCOUNT)
                .fetch_all(&engine.db)
                .await
                .unwrap();
        assert!(
            payloads
                .iter()
                .any(|p| p.contains("note.updated") && p.contains("note-made")),
            "{payloads:?}"
        );
    }

    #[tokio::test]
    async fn an_older_clients_new_note_accept_names_no_note_and_still_lands() {
        let engine = queue_fixture().await;
        let id = insert_agent_proposal(&engine, EARLY).await;

        engine
            .accept_proposal(ACCOUNT, &id, ProposalAcceptInput::default())
            .await
            .unwrap();

        assert_eq!(status_of(&engine, &id).await, ProposalStatus::Accepted);
    }

    /// The server cannot check the browser's id for the note, so it checks what
    /// it can: the note is this account's, has no origin yet, and was made after
    /// the proposal. Anything else is refused and nothing is written.
    #[tokio::test]
    async fn a_new_note_accept_refuses_a_note_it_cannot_vouch_for() {
        let engine = queue_fixture().await;
        accounts::insert(
            &engine.db,
            &AccountRow {
                account_id: "ACRN-SOMEONE-ELSE-0002".into(),
                passphrase_hash: "h".into(),
                kdf_params: "{}".into(),
                status: AccountStatus::Active,
                paid_through_at: None,
                last_login_at: None,
                created_at: EARLY.into(),
            },
        )
        .await
        .unwrap();
        let middle = "2026-07-21T11:00:00Z";
        insert_made_note(&engine, "ACRN-SOMEONE-ELSE-0002", "note-theirs", LATE, None).await;
        insert_made_note(&engine, ACCOUNT, "note-agents", LATE, Some("pair-q")).await;
        insert_made_note(&engine, ACCOUNT, "note-older", EARLY, None).await;

        for note_id in [
            "note-missing",
            "note-theirs",
            "note-agents",
            "note-older",
            "",
        ] {
            let id = insert_agent_proposal(&engine, middle).await;
            let refused = engine
                .accept_proposal(ACCOUNT, &id, accept_naming(note_id))
                .await;
            assert!(refused.is_err(), "{note_id}: accepted");
            assert_eq!(
                status_of(&engine, &id).await,
                ProposalStatus::Pending,
                "{note_id}"
            );
        }
        assert_eq!(
            origin_on(&engine, "ACRN-SOMEONE-ELSE-0002", "note-theirs").await,
            [None, None, None, None]
        );
        assert_eq!(
            origin_on(&engine, ACCOUNT, "note-agents").await,
            [Some("pair-q".into()), None, None, None]
        );
        assert_eq!(
            origin_on(&engine, ACCOUNT, "note-older").await,
            [None, None, None, None]
        );
    }

    /// A new note's accept names its note with an id held to the rules every
    /// other client-supplied id is, so a malformed one is refused as bad input
    /// before it is looked up, even when a note by that id exists.
    #[tokio::test]
    async fn a_new_note_accept_refuses_a_malformed_note_id() {
        let engine = queue_fixture().await;
        let too_long = "n".repeat(65);
        for note_id in ["note made", "note/made", too_long.as_str()] {
            insert_made_note(&engine, ACCOUNT, note_id, LATE, None).await;
            let id = insert_agent_proposal(&engine, EARLY).await;

            let refused = engine
                .accept_proposal(ACCOUNT, &id, accept_naming(note_id))
                .await;

            assert!(
                matches!(refused, Err(EngineError::InvalidInput(_))),
                "{note_id}: {refused:?}"
            );
            assert_eq!(
                status_of(&engine, &id).await,
                ProposalStatus::Pending,
                "{note_id}"
            );
            assert_eq!(
                origin_on(&engine, ACCOUNT, note_id).await,
                [None, None, None, None],
                "{note_id}"
            );
        }
    }

    #[tokio::test]
    async fn an_edits_accept_names_no_note() {
        let engine = queue_fixture().await;
        insert_note(&engine, "note-e", EARLY).await;
        insert_made_note(&engine, ACCOUNT, "note-other", LATE, None).await;
        let id = insert_proposal(&engine, Some("note-e"), ProposalStatus::Pending, LATE).await;

        let refused = engine
            .accept_proposal(ACCOUNT, &id, accept_naming("note-other"))
            .await;

        assert!(refused.is_err());
        assert_eq!(status_of(&engine, &id).await, ProposalStatus::Pending);
        assert_eq!(
            origin_on(&engine, ACCOUNT, "note-other").await,
            [None, None, None, None]
        );
    }

    /// An undo puts the note back as it was before the accept, so it reads as
    /// before and a later accept can record the origin on it again.
    #[tokio::test]
    async fn undo_takes_the_origin_back_off_and_a_second_accept_records_it_again() {
        let engine = queue_fixture().await;
        let id = insert_agent_proposal(&engine, EARLY).await;
        insert_made_note(&engine, ACCOUNT, "note-made", LATE, None).await;
        engine
            .accept_proposal(ACCOUNT, &id, accept_naming("note-made"))
            .await
            .unwrap();

        engine
            .undo_proposal(
                ACCOUNT,
                &id,
                ProposalUndoInput {
                    note_id: Some("note-made".into()),
                },
            )
            .await
            .unwrap();
        assert_eq!(
            origin_on(&engine, ACCOUNT, "note-made").await,
            [None, None, None, None]
        );
        assert_eq!(status_of(&engine, &id).await, ProposalStatus::Pending);

        engine
            .accept_proposal(ACCOUNT, &id, accept_naming("note-made"))
            .await
            .unwrap();
        assert_eq!(
            origin_on(&engine, ACCOUNT, "note-made").await,
            the_proposals_origin()
        );
    }

    /// The browser removes the note once its accept is undone. The proposal
    /// waits again and does not go with it, whether or not the undo named the
    /// note; accepted once more, it goes when the note does.
    #[tokio::test]
    async fn an_undone_new_note_goes_without_its_proposal() {
        for named in [Some("note-made".to_string()), None] {
            let engine = queue_fixture().await;
            let id = insert_agent_proposal(&engine, EARLY).await;
            let purge = || async {
                let gone = superstow_db::sealed::purge_note(&engine.db, ACCOUNT, "note-made", 0);
                assert!(gone.await.unwrap());
            };
            let accept = || async {
                insert_made_note(&engine, ACCOUNT, "note-made", LATE, None).await;
                engine
                    .accept_proposal(ACCOUNT, &id, accept_naming("note-made"))
                    .await
                    .unwrap();
            };

            accept().await;
            let input = ProposalUndoInput {
                note_id: named.clone(),
            };
            engine.undo_proposal(ACCOUNT, &id, input).await.unwrap();
            purge().await;
            assert_eq!(
                status_of(&engine, &id).await,
                ProposalStatus::Pending,
                "{named:?}"
            );

            accept().await;
            assert_eq!(
                origin_on(&engine, ACCOUNT, "note-made").await,
                the_proposals_origin()
            );
            purge().await;
            let left = proposals::get_by_id(&engine.db, &id, ACCOUNT).await;
            assert!(left.unwrap().is_none(), "{named:?}");
        }
    }

    /// History names the agent on the version its accepted edit wrote: not
    /// once that is undone, and again when the edit is accepted again.
    #[tokio::test]
    async fn an_undone_edit_lands_again_and_history_names_its_agent() {
        let engine = queue_fixture().await;
        insert_note(&engine, "note-e", EARLY).await;
        insert_snapshot(&engine, "note-e", "mine", EARLY).await;
        let id = insert_proposal(&engine, Some("note-e"), ProposalStatus::Pending, LATE).await;
        let listed = || async {
            let history = engine.note_history(ACCOUNT, "note-e").await.unwrap();
            let rows = history.unwrap().versions.into_iter();
            rows.map(|v| (v.snapshot_id, v.author.map(|a| a.pairing_id)))
                .collect::<Vec<_>>()
        };
        for snapshot_id in ["edit1", "edit2"] {
            let input = ProposalAcceptInput {
                materialized_snapshot: Some(crate::input::MaterializedSnapshotInput {
                    snapshot_id: snapshot_id.into(),
                    seal_key: None,
                    payload: "bmV3".into(),
                }),
                ..Default::default()
            };
            engine.accept_proposal(ACCOUNT, &id, input).await.unwrap();
            assert_eq!(
                listed().await,
                [
                    (snapshot_id.to_string(), Some("pair-q".to_string())),
                    ("mine".to_string(), None)
                ]
            );
            engine
                .undo_proposal(ACCOUNT, &id, Default::default())
                .await
                .unwrap();
            assert_eq!(listed().await, [("mine".to_string(), None)]);
        }
    }

    #[tokio::test]
    async fn undo_leaves_an_origin_the_accept_did_not_record() {
        let engine = queue_fixture().await;
        let id = insert_agent_proposal(&engine, EARLY).await;
        insert_made_note(&engine, ACCOUNT, "note-made", LATE, None).await;
        engine
            .accept_proposal(ACCOUNT, &id, ProposalAcceptInput::default())
            .await
            .unwrap();
        // Another agent note, recorded by the bridge's own write.
        insert_made_note(&engine, ACCOUNT, "note-bridge", LATE, Some("pair-q")).await;

        engine
            .undo_proposal(
                ACCOUNT,
                &id,
                ProposalUndoInput {
                    note_id: Some("note-bridge".into()),
                },
            )
            .await
            .unwrap();

        assert_eq!(
            origin_on(&engine, ACCOUNT, "note-bridge").await,
            [Some("pair-q".into()), None, None, None]
        );
    }

    #[tokio::test]
    async fn the_queue_is_account_scoped() {
        let engine = queue_fixture().await;
        insert_proposal(&engine, None, ProposalStatus::Pending, EARLY).await;
        // A different account sees none of it.
        let other = engine
            .list_proposals_with_targets("ACRN-SOMEONE-ELSE-0002", ProposalStatusFilter::Pending)
            .await
            .unwrap();
        assert!(other.is_empty());
    }
}
