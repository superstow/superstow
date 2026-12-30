//! Agents' proposals to move or rename a note.
//!
//! Where a note is and where it would go are sealed, so the server never decides
//! a move and never applies one. Every move waits for the person. It is settled
//! only together with the batch in which their browser moves the note: the note,
//! the links to it, the rules and the proposal change in one transaction or not
//! at all.

use serde::Deserialize;
use superstow_db::{proposals, sealed, ProposalStatus};

use crate::error::{EngineError, EngineResult};
use crate::proposals::{
    ensure_key_has_not_moved, ensure_undo_window, proposal_event, resolved_row, set_status_from,
};
use crate::sealed::{validate_sealed, NoteChangeInput};

/// The largest sealed undo record: two paths, each far below this.
const MAX_UNDO_BYTES: usize = 16 * 1024;

/// The move proposal a batch settles, along with the note changes that carry it
/// out.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
pub enum MoveSettleInput {
    Accept {
        proposal_id: String,
        /// What an undo needs, sealed by the browser.
        undo_meta: String,
    },
    Undo {
        proposal_id: String,
        /// When the accept being undone was made, so an undo that arrives late
        /// cannot undo a newer one.
        resolved_at: String,
    },
}

/// A settled move's event, to record with the batch that settled it.
pub(crate) struct Settled {
    pub event_type: &'static str,
    pub payload: String,
}

/// Settle the move `input` names, in the transaction that moves its note.
pub(crate) async fn settle(
    tx: &mut sqlx::Transaction<'static, sqlx::Sqlite>,
    account_id: &str,
    input: &MoveSettleInput,
    changes: &[NoteChangeInput],
    now: &str,
) -> EngineResult<Settled> {
    let (MoveSettleInput::Accept { proposal_id, .. } | MoveSettleInput::Undo { proposal_id, .. }) =
        input;
    let proposal = proposals::get_by_id(&mut **tx, proposal_id, account_id)
        .await?
        .ok_or_else(|| EngineError::not_found("proposal not found"))?;
    if !proposals::is_move(&mut **tx, proposal_id, account_id).await? {
        return Err(EngineError::invalid_input("the proposal is not a move"));
    }
    let target = proposal.target_note_id.as_deref().unwrap_or_default();
    // The note itself must move here: settling alone would say it had.
    if !changes
        .iter()
        .any(|c| c.note_id == target && c.meta.is_some() && !c.purge && c.trashed.is_none())
    {
        return Err(EngineError::invalid_input(
            "the batch does not move the proposal's note",
        ));
    }

    let (to, resolved_at, undo_meta, event_type) = match input {
        MoveSettleInput::Accept { undo_meta, .. } => {
            if proposal.status != ProposalStatus::Pending {
                return Err(EngineError::ProposalSettled);
            }
            validate_sealed("undo_meta", undo_meta, MAX_UNDO_BYTES)?;
            let live = sealed::get_note(&mut **tx, account_id, target)
                .await?
                .is_some_and(|n| n.deleted_at.is_none());
            if !live {
                return Err(EngineError::not_found("target note not found"));
            }
            let to = ProposalStatus::Accepted;
            (to, Some(now), Some(undo_meta), "proposal.resolved")
        }
        MoveSettleInput::Undo { resolved_at, .. } => {
            if proposal.status != ProposalStatus::Accepted
                || proposal.resolved_at.as_deref() != Some(resolved_at)
            {
                return Err(EngineError::ProposalSettled);
            }
            ensure_key_has_not_moved(tx, account_id, proposal_id).await?;
            ensure_undo_window(resolved_at)?;
            (ProposalStatus::Pending, None, None, "proposal.created")
        }
    };
    let from = proposal.status;
    set_status_from(tx, proposal_id, account_id, from, to, resolved_at, None).await?;
    proposals::set_move_undo(&mut **tx, proposal_id, undo_meta.map(String::as_str)).await?;
    let row = resolved_row(&proposal, to, resolved_at.map(str::to_string), None);
    Ok(Settled {
        event_type,
        // No bridge is named: a person's own review is announced to nobody.
        payload: proposal_event(event_type, None, &row)?,
    })
}
