//! Proposal review endpoints: list, accept, reject, dismiss, undo.
//!
//! The write handlers are thin adapters over [`mondview_engine::Engine`], which
//! owns the resolve transactions and event emission. Each write handler supplies
//! a closure that projects the resolved proposal row into the event payload (the
//! wire `Proposal` shape stays a transport concern). `list` is a read and stays
//! here, including its hint computation.

use std::collections::HashMap;

use axum::{
    extract::{Extension, Path, Query, State},
    http::StatusCode,
    Json,
};
use mondview_db::{
    notes,
    notes::NoteRow,
    proposals::{self, ProposalRow},
    ProposalStatus,
};
use mondview_engine::ProposalAcceptInput;

use crate::auth::AuthContext;
use crate::error::ApiResult;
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
        note_type: row.note_type.clone(),
        frontmatter: row
            .frontmatter_json
            .as_deref()
            .and_then(|s| serde_json::from_str(s).ok()),
        schema_status: row.schema_status.clone(),
        issues: row
            .issues_json
            .as_deref()
            .and_then(|s| serde_json::from_str(s).ok()),
        model: row.model.clone(),
        prompt_hint: row.prompt_hint.clone(),
        summary: row.summary.clone(),
        session_id: row.session_id.clone(),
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

fn proposal_with_hints(row: &ProposalRow, notes: &HashMap<String, NoteRow>) -> Proposal {
    // Only compute hints for pending proposals.
    if row.status != ProposalStatus::Pending {
        return proposal_from_row(row);
    }

    let mut hints: Vec<ProposalHint> = vec![];

    // Merge stored hints (computed during MCP propose_note).
    if let Some(ref hj) = row.hints_json {
        if let Ok(stored) = serde_json::from_str::<Vec<serde_json::Value>>(hj) {
            for v in stored {
                if let Ok(hint) = serde_json::from_value::<ProposalHint>(v) {
                    hints.push(hint);
                }
            }
        }
    }

    // stale_read: target note updated since proposal was created.
    if let Some(ref nid) = row.target_note_id {
        if let Some(note) = notes.get(nid) {
            if note.updated_at > row.created_at {
                hints.push(ProposalHint::StaleRead {
                    note_id: nid.clone(),
                    note_path: note.path.clone().unwrap_or_default(),
                    changed_paragraph_id: String::new(),
                });
            }
        }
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
    // Fetch all, then filter in Rust. "resolved" = any non-pending status.
    let all = proposals::list_for_account(&state.db, &ctx.account_id, None).await?;

    let filtered: Vec<&ProposalRow> = all
        .iter()
        .filter(|row| match query.status.as_deref() {
            Some("pending") => row.status == ProposalStatus::Pending,
            Some("resolved") => row.status != ProposalStatus::Pending,
            _ => true,
        })
        .collect();

    // Batch-fetch all target notes in a single query to avoid N+1 round-trips.
    let pending_note_ids: Vec<&str> = filtered
        .iter()
        .filter(|r| r.status == ProposalStatus::Pending)
        .filter_map(|r| r.target_note_id.as_deref())
        .collect::<std::collections::HashSet<_>>()
        .into_iter()
        .collect();

    let target_notes: HashMap<String, NoteRow> =
        notes::get_by_ids_for_account(&state.db, &pending_note_ids, &ctx.account_id)
            .await?
            .into_iter()
            .map(|n| (n.note_id.clone(), n))
            .collect();

    let result = filtered
        .iter()
        .map(|row| proposal_with_hints(row, &target_notes))
        .collect();

    Ok(Json(result))
}

pub async fn accept(
    State(state): State<AppState>,
    Extension(ctx): Extension<AuthContext>,
    Path(proposal_id): Path<String>,
    Json(input): Json<ProposalAcceptInput>,
) -> ApiResult<Json<Proposal>> {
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

pub async fn undo(
    State(state): State<AppState>,
    Extension(ctx): Extension<AuthContext>,
    Path(proposal_id): Path<String>,
) -> ApiResult<Json<Proposal>> {
    let updated = state
        .engine
        .undo_proposal(&ctx.account_id, &proposal_id, |row| {
            proposal_event("proposal.created", row)
        })
        .await?;
    Ok(Json(proposal_from_row(&updated)))
}
