//! Notes endpoints: list, create, get, patch, metadata-patch, ops,
//! delete, restore, permanent-delete.
//!
//! The write handlers are thin adapters over [`remstow_engine::Engine`]: they
//! extract the request, call the engine (which owns validation, id/timestamp
//! minting, multi-write transactions, and event emission), and map the returned
//! DB row to the wire DTO. Reads stay here — they carry no domain logic.

use axum::{
    extract::{Extension, Path, Query, State},
    http::{HeaderMap, StatusCode},
    Json,
};
use remstow_db::{notes::NoteRow, ops::OpRow, snapshots::SnapshotRow};
use remstow_engine::{NoteCreateInput, NoteMetadataPatchInput, NotePatchInput};
use serde_json::Value;

use crate::auth::AuthContext;
use crate::error::{ApiError, ApiResult};
use crate::state::AppState;
use crate::wire::{
    AgentProvenance, NoteListQuery, NoteMetadata, NoteOpsQuery, NoteSearchQuery, NoteSnapshot, Op,
};

/// The originating client id from the `x-client-id` request header, if any.
/// Passed to the engine so the emitted `note.updated` event carries an `origin`
/// tag the WebSocket layer uses to avoid echoing a client its own write (see
/// `ws.rs`). Validated (1–64 chars, alphanumeric/`_`/`-`) so an oversized or
/// garbage header can't bloat the persisted event payload; invalid -> `None`.
fn client_origin(headers: &HeaderMap) -> Option<&str> {
    headers
        .get("x-client-id")
        .and_then(|v| v.to_str().ok())
        .filter(|id| remstow_engine::validation::validate_client_id(id, "x-client-id").is_ok())
}

fn note_metadata_from_row(row: &NoteRow) -> ApiResult<NoteMetadata> {
    let frontmatter: Value = serde_json::from_str(&row.frontmatter)?;
    let structure: Option<Value> = row
        .structure
        .as_deref()
        .map(serde_json::from_str)
        .transpose()?;
    Ok(NoteMetadata {
        note_id: row.note_id.clone(),
        note_type: row.note_type.clone(),
        path: row.path.clone(),
        frontmatter,
        structure,
        created_at: row.created_at.clone(),
        updated_at: row.updated_at.clone(),
        deleted_at: row.deleted_at.clone(),
        origin: row
            .origin_pairing_id
            .as_ref()
            .map(|pairing_id| AgentProvenance {
                pairing_id: pairing_id.clone(),
                model: row.origin_model.clone(),
                prompt_hint: row.origin_prompt_hint.clone(),
                session_id: row.origin_session_id.clone(),
            }),
    })
}

fn snapshot_from_row(row: &SnapshotRow) -> NoteSnapshot {
    NoteSnapshot {
        note_id: row.note_id.clone(),
        snapshot_id: row.snapshot_id.clone(),
        ciphertext: row.payload.clone(),
        nonce: row.nonce.clone(),
        associated_data: row.associated_data.clone(),
        op_count: row.op_count,
        created_at: row.created_at.clone(),
    }
}

fn op_from_row(row: &OpRow) -> Op {
    Op {
        op_id: row.op_id.clone(),
        note_id: row.note_id.clone(),
        kind: row.kind.clone(),
        payload_ciphertext: row.payload_ciphertext.clone(),
        nonce: row.nonce.clone(),
        associated_data: row.associated_data.clone(),
        created_at: row.created_at.clone(),
        provenance: row.pairing_id.as_ref().map(|pairing_id| AgentProvenance {
            pairing_id: pairing_id.clone(),
            model: row.model.clone(),
            prompt_hint: row.prompt_hint.clone(),
            session_id: row.session_id.clone(),
        }),
    }
}

// ─── handlers ──────────────────────────────────────────────────────────────

pub async fn list(
    State(state): State<AppState>,
    Extension(ctx): Extension<AuthContext>,
    Query(query): Query<NoteListQuery>,
) -> ApiResult<Json<Vec<NoteMetadata>>> {
    let rows = state
        .engine
        .list_notes(&ctx.account_id, query.include_deleted_flag())
        .await?;
    let metadata: ApiResult<Vec<NoteMetadata>> = rows.iter().map(note_metadata_from_row).collect();
    Ok(Json(metadata?))
}

pub async fn search(
    State(state): State<AppState>,
    Extension(ctx): Extension<AuthContext>,
    Query(query): Query<NoteSearchQuery>,
) -> ApiResult<Json<Vec<NoteMetadata>>> {
    let q = query.q.as_deref().unwrap_or("").trim().to_string();
    if q.len() > 512 {
        return Err(ApiError::invalid_input(
            "search query exceeds 512-character limit",
        ));
    }
    let limit = query.limit.unwrap_or(20).clamp(1, 100);
    let rows = state
        .engine
        // The web search UI has no type facet; MCP's `vault_search` does.
        .search_notes(&ctx.account_id, &q, None, limit)
        .await?;
    let metadata: ApiResult<Vec<NoteMetadata>> = rows.iter().map(note_metadata_from_row).collect();
    Ok(Json(metadata?))
}

pub async fn create(
    State(state): State<AppState>,
    Extension(ctx): Extension<AuthContext>,
    Json(input): Json<NoteCreateInput>,
) -> ApiResult<(StatusCode, Json<NoteMetadata>)> {
    super::account::require_key_wrap(&state, &ctx.account_id).await?;
    let row = state.engine.create_note(&ctx.account_id, input).await?;
    Ok((StatusCode::CREATED, Json(note_metadata_from_row(&row)?)))
}

pub async fn get_snapshot(
    State(state): State<AppState>,
    Extension(ctx): Extension<AuthContext>,
    Path(note_id): Path<String>,
) -> ApiResult<Json<NoteSnapshot>> {
    let snap = state
        .engine
        .get_head_snapshot(&ctx.account_id, &note_id)
        .await?
        .ok_or_else(|| ApiError::not_found("note not found"))?;
    Ok(Json(snapshot_from_row(&snap)))
}

pub async fn patch(
    State(state): State<AppState>,
    Extension(ctx): Extension<AuthContext>,
    Path(note_id): Path<String>,
    headers: HeaderMap,
    Json(input): Json<NotePatchInput>,
) -> ApiResult<Json<NoteSnapshot>> {
    super::account::require_key_wrap(&state, &ctx.account_id).await?;
    let origin = client_origin(&headers);
    let snap = state
        .engine
        .patch_note(&ctx.account_id, &note_id, input, origin)
        .await?;
    Ok(Json(snapshot_from_row(&snap)))
}

pub async fn patch_metadata(
    State(state): State<AppState>,
    Extension(ctx): Extension<AuthContext>,
    Path(note_id): Path<String>,
    headers: HeaderMap,
    Json(input): Json<NoteMetadataPatchInput>,
) -> ApiResult<Json<NoteMetadata>> {
    let origin = client_origin(&headers);
    let row = state
        .engine
        .patch_note_metadata(&ctx.account_id, &note_id, input, origin)
        .await?;
    note_metadata_from_row(&row).map(Json)
}

pub async fn list_ops(
    State(state): State<AppState>,
    Extension(ctx): Extension<AuthContext>,
    Path(note_id): Path<String>,
    Query(query): Query<NoteOpsQuery>,
) -> ApiResult<Json<Vec<Op>>> {
    let since = query.since.as_deref().unwrap_or("");
    let rows = state
        .engine
        .list_ops_since(&ctx.account_id, &note_id, since)
        .await?;
    Ok(Json(rows.iter().map(op_from_row).collect()))
}

pub async fn delete(
    State(state): State<AppState>,
    Extension(ctx): Extension<AuthContext>,
    Path(note_id): Path<String>,
) -> ApiResult<StatusCode> {
    if state.engine.delete_note(&ctx.account_id, &note_id).await? {
        Ok(StatusCode::NO_CONTENT)
    } else {
        Err(ApiError::not_found("note not found"))
    }
}

pub async fn restore(
    State(state): State<AppState>,
    Extension(ctx): Extension<AuthContext>,
    Path(note_id): Path<String>,
) -> ApiResult<Json<NoteMetadata>> {
    let row = state.engine.restore_note(&ctx.account_id, &note_id).await?;
    note_metadata_from_row(&row).map(Json)
}

pub async fn purge(
    State(state): State<AppState>,
    Extension(ctx): Extension<AuthContext>,
    Path(note_id): Path<String>,
) -> ApiResult<StatusCode> {
    if state.engine.purge_note(&ctx.account_id, &note_id).await? {
        Ok(StatusCode::NO_CONTENT)
    } else {
        Err(ApiError::not_found("note not found"))
    }
}
