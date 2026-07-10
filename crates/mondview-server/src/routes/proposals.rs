//! Proposal review endpoints: list, accept, reject, dismiss, undo.

use std::collections::HashMap;
use std::sync::Arc;

use axum::{
    extract::{Extension, Path, Query, State},
    http::StatusCode,
    Json,
};
use mondview_core::new_op_id;
use mondview_db::{
    events, notes,
    notes::NoteRow,
    ops,
    ops::OpRow,
    proposals::{self, ProposalRow},
    snapshots, ProposalStatus,
};
use time::{format_description::well_known::Rfc3339, OffsetDateTime};

use crate::auth::AuthContext;
use crate::error::{ApiError, ApiResult};
use crate::state::AppState;
use crate::wire::{
    ChangedParagraph, ConflictDetails, OpInput, Proposal, ProposalAcceptRequest, ProposalHint,
    ProposalListQuery, ProposalRejectRequest,
};

/// Ceiling for a materialised snapshot's ciphertext. A legitimate value is the
/// base64 of a 1 MiB plaintext body plus envelope overhead (~1.33 MiB); 1.5 MiB
/// gives headroom while sitting below axum's 2 MiB request-body limit, so this is
/// a tighter, semantic bound (clean 400 + reason) rather than a raw 413.
const MAX_SNAPSHOT_CIPHERTEXT_BYTES: usize = 1536 * 1024;

fn now_iso() -> String {
    OffsetDateTime::now_utc()
        .format(&Rfc3339)
        .expect("Rfc3339 formatting is infallible")
}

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
        hints: Some(hints),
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

async fn publish_event(
    state: &AppState,
    account_id: &str,
    event_type: &str,
    payload: serde_json::Value,
    at: &str,
) -> ApiResult<()> {
    let s = serde_json::to_string(&payload)?;
    events::insert(&state.db, account_id, event_type, &s, at).await?;
    state.event_bus.publish(account_id, Arc::new(s));
    Ok(())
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
    Json(req): Json<ProposalAcceptRequest>,
) -> ApiResult<Json<Proposal>> {
    let proposal = proposals::get_by_id(&state.db, &proposal_id, &ctx.account_id)
        .await?
        .ok_or_else(|| ApiError::not_found("proposal not found"))?;

    if proposal.status != ProposalStatus::Pending {
        return Err(ApiError::invalid_input("proposal is not pending"));
    }

    let now = now_iso();

    // If there's a target note, check for conflict and optionally apply ops.
    if let Some(note_id) = &proposal.target_note_id {
        // Validate new-note path: no target + edited_ops is deferred.
        // (handled below when target_note_id is None)
        let note = notes::get_by_id(&state.db, note_id, &ctx.account_id)
            .await?
            .ok_or_else(|| ApiError::not_found("target note not found"))?;

        // Conflict: note was updated after this proposal was created.
        if note.updated_at > proposal.created_at {
            let latest_ops = ops::list_since(&state.db, note_id, &ctx.account_id, "").await?;
            let current_head_op_id = latest_ops
                .last()
                .map(|o| o.op_id.clone())
                .unwrap_or_default();
            let details = ConflictDetails {
                current_head_op_id,
                changed_paragraphs: Vec::<ChangedParagraph>::new(),
            };
            return Err(ApiError::conflict(
                "target note has been updated since this proposal was created",
            )
            .with_details(serde_json::to_value(&details)?));
        }

        // Apply edited_ops if any. The accepted ops carry the proposal's agent
        // provenance so the change's origin persists as immutable note history.
        // Deliberate semantic: provenance records *where this change came from*
        // (the agent proposal that introduced it), not verbatim authorship — a
        // reviewer who tweaks the body before accepting is refining the proposed
        // change, not erasing its agent origin. ("Proposed by", not "typed by".)
        if let Some(ops_input) = &req.edited_ops {
            if !ops_input.is_empty() {
                let prov = OpProvenance {
                    pairing_id: Some(proposal.pairing_id.as_str()),
                    model: proposal.model.as_deref(),
                    prompt_hint: proposal.prompt_hint.as_deref(),
                    session_id: proposal.session_id.as_deref(),
                };
                let op_rows = build_op_rows(ops_input, note_id, &ctx.account_id, &now, &prov);
                ops::insert_batch(&state.db, &op_rows).await?;
                notes::touch_updated_at(&state.db, note_id, &ctx.account_id, &now).await?;
            }
        }
        // Materialise the edit into a fresh head snapshot so reads reflect it.
        // Same timestamp as the op, so undo (which deletes both by timestamp)
        // reverts them together. The client sealed it under the snapshot AD.
        if let Some(snap) = &req.materialized_snapshot {
            // Validate the client-minted snapshot before it becomes the head:
            // a present-but-empty id, or a ciphertext past the ceiling (base64 of
            // a 1 MiB body + envelope), is rejected rather than stored unbounded.
            if snap.snapshot_id.trim().is_empty() || snap.snapshot_id.len() > 128 {
                return Err(ApiError::invalid_input(
                    "materialized_snapshot.snapshot_id is missing or malformed",
                ));
            }
            if snap.ciphertext.len() > MAX_SNAPSHOT_CIPHERTEXT_BYTES {
                return Err(ApiError::invalid_input(
                    "materialized_snapshot.ciphertext exceeds the size limit",
                ));
            }
            snapshots::insert(
                &state.db,
                &mondview_db::snapshots::SnapshotRow {
                    snapshot_id: snap.snapshot_id.clone(),
                    note_id: note_id.to_string(),
                    ciphertext: snap.ciphertext.clone(),
                    nonce: String::new(),
                    associated_data: String::new(),
                    op_count: 0,
                    created_at: now.clone(),
                },
            )
            .await?;
            notes::touch_updated_at(&state.db, note_id, &ctx.account_id, &now).await?;
        }
    } else if req.edited_ops.as_ref().is_some_and(|v| !v.is_empty()) {
        return Err(ApiError::invalid_input(
            "edited_ops requires a target_note_id; new-note acceptance is not yet supported",
        ));
    }

    proposals::update_status(
        &state.db,
        &proposal_id,
        &ctx.account_id,
        ProposalStatus::Accepted,
        Some(&now),
        None,
    )
    .await?;

    let updated = proposals::get_by_id(&state.db, &proposal_id, &ctx.account_id)
        .await?
        .ok_or_else(|| ApiError::not_found("proposal not found"))?;

    publish_event(
        &state,
        &ctx.account_id,
        "proposal.resolved",
        serde_json::json!({
            "type": "proposal.resolved",
            "proposal": proposal_from_row(&updated)
        }),
        &now,
    )
    .await?;

    Ok(Json(proposal_from_row(&updated)))
}

pub async fn reject(
    State(state): State<AppState>,
    Extension(ctx): Extension<AuthContext>,
    Path(proposal_id): Path<String>,
    Json(req): Json<ProposalRejectRequest>,
) -> ApiResult<Json<Proposal>> {
    let proposal = proposals::get_by_id(&state.db, &proposal_id, &ctx.account_id)
        .await?
        .ok_or_else(|| ApiError::not_found("proposal not found"))?;

    if proposal.status != ProposalStatus::Pending {
        return Err(ApiError::invalid_input("proposal is not pending"));
    }

    let now = now_iso();

    proposals::update_status(
        &state.db,
        &proposal_id,
        &ctx.account_id,
        ProposalStatus::Rejected,
        Some(&now),
        req.reason_ciphertext.as_deref(),
    )
    .await?;

    let updated = proposals::get_by_id(&state.db, &proposal_id, &ctx.account_id)
        .await?
        .ok_or_else(|| ApiError::not_found("proposal not found"))?;

    publish_event(
        &state,
        &ctx.account_id,
        "proposal.resolved",
        serde_json::json!({
            "type": "proposal.resolved",
            "proposal": proposal_from_row(&updated)
        }),
        &now,
    )
    .await?;

    Ok(Json(proposal_from_row(&updated)))
}

pub async fn dismiss(
    State(state): State<AppState>,
    Extension(ctx): Extension<AuthContext>,
    Path(proposal_id): Path<String>,
) -> ApiResult<StatusCode> {
    let proposal = proposals::get_by_id(&state.db, &proposal_id, &ctx.account_id)
        .await?
        .ok_or_else(|| ApiError::not_found("proposal not found"))?;

    if proposal.status != ProposalStatus::Pending {
        return Err(ApiError::invalid_input("proposal is not pending"));
    }

    let now = now_iso();

    proposals::update_status(
        &state.db,
        &proposal_id,
        &ctx.account_id,
        ProposalStatus::Dismissed,
        Some(&now),
        None,
    )
    .await?;

    let updated = proposals::get_by_id(&state.db, &proposal_id, &ctx.account_id)
        .await?
        .ok_or_else(|| ApiError::not_found("proposal not found"))?;

    publish_event(
        &state,
        &ctx.account_id,
        "proposal.resolved",
        serde_json::json!({
            "type": "proposal.resolved",
            "proposal": proposal_from_row(&updated)
        }),
        &now,
    )
    .await?;

    Ok(StatusCode::NO_CONTENT)
}

pub async fn undo(
    State(state): State<AppState>,
    Extension(ctx): Extension<AuthContext>,
    Path(proposal_id): Path<String>,
) -> ApiResult<Json<Proposal>> {
    let proposal = proposals::get_by_id(&state.db, &proposal_id, &ctx.account_id)
        .await?
        .ok_or_else(|| ApiError::not_found("proposal not found"))?;

    // Already pending is idempotent.
    if proposal.status == ProposalStatus::Pending {
        return Ok(Json(proposal_from_row(&proposal)));
    }

    // An auto-accepted *new* note is a normal note now; reversing it means
    // deleting that note, not re-queuing the proposal (which would leave the
    // note committed and could duplicate it on a re-accept). Direct the caller
    // to the normal delete flow.
    if proposal.auto_accepted && proposal.target_note_id.is_none() {
        return Err(ApiError::invalid_input(
            "this auto-accepted note is a normal note now — delete it from the vault to remove it",
        ));
    }

    let resolved_at = proposal
        .resolved_at
        .as_deref()
        .ok_or_else(|| ApiError::invalid_input("proposal has no resolved_at timestamp"))?;

    // The ten-second undo window applies only to interactive accepts.
    // Auto-accepted proposals were committed with no human present, so the
    // wall-clock window had no meaning at accept time.
    // They stay reversible from History; the op-log reversal below is the
    // safety net.
    if !proposal.auto_accepted {
        let resolved = OffsetDateTime::parse(resolved_at, &Rfc3339)
            .map_err(|_| ApiError::invalid_input("invalid resolved_at timestamp"))?;
        let window = OffsetDateTime::now_utc() - resolved;
        if window.whole_seconds() > 10 {
            return Err(ApiError::invalid_input(
                "undo window has expired (10 seconds)",
            ));
        }
    }

    let now = now_iso();

    // If this was an accepted proposal with a target note, reverse the inserted ops.
    if proposal.status == ProposalStatus::Accepted {
        if let Some(note_id) = &proposal.target_note_id {
            ops::delete_for_note_at(&state.db, note_id, &ctx.account_id, resolved_at).await?;
            // Remove the snapshot the accept materialised (same timestamp), so the
            // prior snapshot becomes the head again and reads revert with the op.
            snapshots::delete_for_note_at(&state.db, note_id, &ctx.account_id, resolved_at).await?;

            // Restore updated_at to the latest remaining op or snapshot timestamp.
            let remaining = ops::list_since(&state.db, note_id, &ctx.account_id, "").await?;
            let snap = snapshots::get_latest_for_note(&state.db, note_id, &ctx.account_id).await?;
            let snap_at = snap.as_ref().map(|s| s.created_at.as_str()).unwrap_or("");
            let op_at = remaining
                .last()
                .map(|o| o.created_at.as_str())
                .unwrap_or("");
            let restored_at = if op_at > snap_at { op_at } else { snap_at };
            if !restored_at.is_empty() {
                notes::touch_updated_at(&state.db, note_id, &ctx.account_id, restored_at).await?;
            }
        }
    }

    proposals::update_status(
        &state.db,
        &proposal_id,
        &ctx.account_id,
        ProposalStatus::Pending,
        None,
        None,
    )
    .await?;

    let updated = proposals::get_by_id(&state.db, &proposal_id, &ctx.account_id)
        .await?
        .ok_or_else(|| ApiError::not_found("proposal not found"))?;

    publish_event(
        &state,
        &ctx.account_id,
        "proposal.created",
        serde_json::json!({
            "type": "proposal.created",
            "proposal": proposal_from_row(&updated)
        }),
        &now,
    )
    .await?;

    Ok(Json(proposal_from_row(&updated)))
}

/// Provenance stamped onto each accepted op — the agent origin carried over
/// from the proposal so it survives as immutable note history.
struct OpProvenance<'a> {
    pairing_id: Option<&'a str>,
    model: Option<&'a str>,
    prompt_hint: Option<&'a str>,
    session_id: Option<&'a str>,
}

fn build_op_rows(
    inputs: &[OpInput],
    note_id: &str,
    account_id: &str,
    at: &str,
    prov: &OpProvenance<'_>,
) -> Vec<OpRow> {
    inputs
        .iter()
        .map(|o| OpRow {
            op_id: new_op_id(),
            note_id: note_id.to_string(),
            account_id: account_id.to_string(),
            kind: o.kind.clone(),
            payload_ciphertext: o.payload_ciphertext.clone(),
            nonce: o.nonce.clone(),
            associated_data: o.associated_data.clone(),
            created_at: at.to_string(),
            pairing_id: prov.pairing_id.map(str::to_string),
            model: prov.model.map(str::to_string),
            prompt_hint: prov.prompt_hint.map(str::to_string),
            session_id: prov.session_id.map(str::to_string),
        })
        .collect()
}
