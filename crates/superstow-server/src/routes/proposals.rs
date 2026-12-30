//! Proposal review endpoints: list, accept, reject, dismiss, undo.
//!
//! The write handlers are thin adapters over [`superstow_engine::Engine`], which
//! owns the resolve transactions and event emission, the events' payloads
//! included. `list` is a read and stays here, including its hint computation.

use axum::{
    body::Bytes,
    extract::{Extension, Path, Query, State},
    http::StatusCode,
    Json,
};
use superstow_db::ProposalStatus;
use superstow_engine::{
    ProposalAcceptInput, ProposalStatusFilter, ProposalUndoInput, ProposalWithTarget,
};

use crate::auth::AuthContext;
use crate::error::{ApiError, ApiResult};
use crate::state::AppState;
use crate::wire::{Proposal, ProposalHint, ProposalListQuery, ProposalMove, ProposalRejectRequest};
use crate::write_allowance::MeteredJson;

fn proposal_with_hints(item: &ProposalWithTarget) -> Proposal {
    let row = &item.proposal;

    // Only compute hints for pending proposals. Resolved ones serialise
    // `hints: null`; pending ones serialise `[]` even when empty, so this early
    // return is load-bearing for the wire shape.
    if row.status != ProposalStatus::Pending {
        return Proposal::from(row);
    }

    // The engine derives both the verdict and the payload; this is only the
    // wire projection. The path is sealed, so the server sends it empty.
    let hints = item
        .stale_read_hint()
        .map(|hint| ProposalHint::StaleRead {
            note_id: hint.note_id,
            note_path: String::new(),
            changed_paragraph_id: None,
        })
        .into_iter()
        .collect();

    Proposal {
        hints: Some(hints),
        ..Proposal::from(row)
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
    // projection: the hints and their Some(vec)/None shape.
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
                if let Some(seal) = seals.get(&p.proposal_id) {
                    p.seal_key = seal.seal_key;
                    p.meta = seal.meta.clone();
                    if seal.is_move {
                        p.moves = Some(ProposalMove {
                            undo_meta: seal.undo_meta.clone(),
                        });
                        // A move is stale when the note's path has changed, which
                        // is sealed: the browser says. A newer body is no matter.
                        p.hints = p.hints.map(|_| Vec::new());
                    }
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
    MeteredJson(input): MeteredJson<ProposalAcceptInput>,
) -> ApiResult<Json<Proposal>> {
    state.engine.require_key_wrap(&ctx.account_id).await?;
    let updated = state
        .engine
        .accept_proposal(&ctx.account_id, &proposal_id, input)
        .await?;
    Ok(Json(Proposal::from(&updated)))
}

pub async fn reject(
    State(state): State<AppState>,
    Extension(ctx): Extension<AuthContext>,
    Path(proposal_id): Path<String>,
    MeteredJson(req): MeteredJson<ProposalRejectRequest>,
) -> ApiResult<Json<Proposal>> {
    let updated = state
        .engine
        .reject_proposal(
            &ctx.account_id,
            &proposal_id,
            req.reason_ciphertext.as_deref(),
        )
        .await?;
    Ok(Json(Proposal::from(&updated)))
}

pub async fn dismiss(
    State(state): State<AppState>,
    Extension(ctx): Extension<AuthContext>,
    Path(proposal_id): Path<String>,
) -> ApiResult<StatusCode> {
    state
        .engine
        .dismiss_proposal(&ctx.account_id, &proposal_id)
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
        .undo_proposal(&ctx.account_id, &proposal_id, input)
        .await?;
    Ok(Json(Proposal::from(&updated)))
}
