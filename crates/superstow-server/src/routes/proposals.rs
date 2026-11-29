//! Proposal review endpoints: list, accept, reject, dismiss, undo.
//!
//! The write handlers are thin adapters over [`superstow_engine::Engine`], which
//! owns the resolve transactions and event emission. Each write handler supplies
//! a closure that projects the resolved proposal row into the event payload (the
//! wire `Proposal` shape stays a transport concern). `list` is a read and stays
//! here, including its hint computation.

use axum::{
    body::Bytes,
    extract::{Extension, Path, Query, State},
    http::StatusCode,
    Json,
};
use superstow_db::{proposals::ProposalRow, ProposalStatus};
use superstow_engine::{
    ProposalAcceptInput, ProposalStatusFilter, ProposalUndoInput, ProposalWithTarget,
};

use crate::auth::AuthContext;
use crate::error::{ApiError, ApiResult};
use crate::state::AppState;
use crate::wire::{Proposal, ProposalHint, ProposalListQuery, ProposalRejectRequest};

fn proposal_from_row(row: &ProposalRow) -> Proposal {
    Proposal {
        proposal_id: row.proposal_id.clone(),
        target_note_id: row.target_note_id.clone(),
        pairing_id: row.pairing_id.clone(),
        body_ciphertext: row.body_ciphertext.clone(),
        nonce: row.nonce.clone(),
        associated_data: row.associated_data.clone(),
        status: row.status,
        created_at: row.created_at.clone(),
        resolved_at: row.resolved_at.clone(),
        resolution_reason_ciphertext: row.resolution_reason_ciphertext.clone(),
        hints: None,
        auto_accepted: row.auto_accepted,
        frontmatter: row
            .frontmatter_json
            .as_deref()
            .and_then(|s| serde_json::from_str(s).ok()),
        model: row.model.clone(),
        prompt_hint: row.prompt_hint.clone(),
        summary: row.summary.clone(),
        session_id: row.session_id.clone(),
        base_snapshot_id: row.base_snapshot_id.clone(),
        seal_key: 0,
        meta: None,
    }
}

/// Build the `{ "type": <event_type>, "proposal": <Proposal> }` event payload
/// the WS layer delivers. Passed to the engine so the wire DTO projection stays
/// in the transport layer while the engine owns emission timing.
fn proposal_event(event_type: &str, row: &ProposalRow) -> serde_json::Value {
    serde_json::json!({
        "type": event_type,
        "proposal": proposal_from_row(row),
    })
}

fn proposal_with_hints(item: &ProposalWithTarget) -> Proposal {
    let row = &item.proposal;

    // Only compute hints for pending proposals. Resolved ones serialise
    // `hints: null`; pending ones serialise `[]` even when empty, so this early
    // return is load-bearing for the wire shape.
    if row.status != ProposalStatus::Pending {
        return proposal_from_row(row);
    }

    let mut hints: Vec<ProposalHint> = vec![];

    // Merge stored hints, if any were written. Unparseable or retired kinds
    // are dropped silently.
    if let Some(ref hj) = row.hints_json {
        if let Ok(stored) = serde_json::from_str::<Vec<serde_json::Value>>(hj) {
            for v in stored {
                if let Ok(hint) = serde_json::from_value::<ProposalHint>(v) {
                    hints.push(hint);
                }
            }
        }
    }

    // stale_read: appended AFTER the stored hints. The engine derives both
    // the verdict and the payload; this is only the wire projection.
    if let Some(hint) = item.stale_read_hint() {
        hints.push(ProposalHint::StaleRead {
            note_id: hint.note_id,
            note_path: hint.note_path,
            changed_paragraph_id: None,
        });
    }

    Proposal {
        hints: Some(hints),
        ..proposal_from_row(row)
    }
}

// ─── handlers ──────────────────────────────────────────────────────────────

pub async fn list(
    State(state): State<AppState>,
    Extension(ctx): Extension<AuthContext>,
    Query(query): Query<ProposalListQuery>,
) -> ApiResult<Json<Vec<Proposal>>> {
    // The engine owns the pending-vs-resolved predicate, the deduplicated batch
    // fetch of target notes, and the staleness rule. What stays here is the wire
    // projection: the stored-hint merge, the hint order, and the
    // Some(vec)/None shape.
    let filter = ProposalStatusFilter::from_query(query.status.as_deref())
        .ok_or_else(|| ApiError::invalid_input("status must be pending or resolved"))?;
    let items = state
        .engine
        .list_proposals_with_targets(&ctx.account_id, filter)
        .await?;

    let listed: Vec<&str> = items
        .iter()
        .map(|item| item.proposal.proposal_id.as_str())
        .collect();
    let seals = state
        .engine
        .bridge_proposal_seals(&ctx.account_id, &listed)
        .await?;
    Ok(Json(
        items
            .iter()
            .map(|item| {
                let mut p = proposal_with_hints(item);
                if let Some((key, meta)) = seals.get(&p.proposal_id) {
                    p.seal_key = *key;
                    p.meta = meta.clone();
                }
                p
            })
            .collect(),
    ))
}

pub async fn accept(
    State(state): State<AppState>,
    Extension(ctx): Extension<AuthContext>,
    Path(proposal_id): Path<String>,
    Json(input): Json<ProposalAcceptInput>,
) -> ApiResult<Json<Proposal>> {
    super::account::require_key_wrap(&state, &ctx.account_id).await?;
    let updated = state
        .engine
        .accept_proposal(&ctx.account_id, &proposal_id, input, |row| {
            proposal_event("proposal.resolved", row)
        })
        .await?;
    Ok(Json(proposal_from_row(&updated)))
}

pub async fn reject(
    State(state): State<AppState>,
    Extension(ctx): Extension<AuthContext>,
    Path(proposal_id): Path<String>,
    Json(req): Json<ProposalRejectRequest>,
) -> ApiResult<Json<Proposal>> {
    let updated = state
        .engine
        .reject_proposal(
            &ctx.account_id,
            &proposal_id,
            req.reason_ciphertext.as_deref(),
            |row| proposal_event("proposal.resolved", row),
        )
        .await?;
    Ok(Json(proposal_from_row(&updated)))
}

pub async fn dismiss(
    State(state): State<AppState>,
    Extension(ctx): Extension<AuthContext>,
    Path(proposal_id): Path<String>,
) -> ApiResult<StatusCode> {
    state
        .engine
        .dismiss_proposal(&ctx.account_id, &proposal_id, |row| {
            proposal_event("proposal.resolved", row)
        })
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

/// The body is optional: an older client sends none, and a new note's undo
/// sends the note its accept recorded an origin on. One that is sent but does
/// not parse is refused, not read as none.
pub async fn undo(
    State(state): State<AppState>,
    Extension(ctx): Extension<AuthContext>,
    Path(proposal_id): Path<String>,
    body: Bytes,
) -> ApiResult<Json<Proposal>> {
    let input: ProposalUndoInput = if body.is_empty() {
        ProposalUndoInput::default()
    } else {
        serde_json::from_slice(&body)
            .map_err(|_| ApiError::invalid_input("the undo request body is malformed"))?
    };
    let updated = state
        .engine
        .undo_proposal(&ctx.account_id, &proposal_id, input, |row| {
            proposal_event("proposal.created", row)
        })
        .await?;
    Ok(Json(proposal_from_row(&updated)))
}
