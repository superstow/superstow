//! Notes endpoints: list, create, get, get several, patch (body), ops.
//!
//! A note's path, frontmatter and structure travel sealed (`meta`). Changes to
//! them, to its access level, its trash state, or deleting it for good, go
//! through the versioned batch (`sealed.rs`). The server never receives a
//! readable path.
//!
//! The write handlers are thin adapters over [`superstow_engine::Engine`]: they
//! extract the request, call the engine (which owns validation, id/timestamp
//! minting, multi-write transactions, and event emission), and map the returned
//! DB row to the wire DTO. Reads stay here — they carry no domain logic.

use axum::{
    extract::{Extension, Path, Query, State},
    http::{HeaderMap, StatusCode},
    Json,
};
use serde::Deserialize;
use superstow_db::{
    folder_settings::Access, ops::OpRow, sealed::SealedNoteRow, snapshots::SnapshotRow,
};
use superstow_engine::{NoteCreateInput, NotePatchInput};

use crate::auth::AuthContext;
use crate::error::{ApiError, ApiResult};
use crate::state::AppState;
use crate::wire::{AgentProvenance, NoteListQuery, NoteOpsQuery, NoteRecord, NoteSnapshot, Op};

/// The originating client id from the `x-client-id` request header, if any.
/// Passed to the engine so the emitted `note.updated` event carries an `origin`
/// tag the WebSocket layer uses to avoid echoing a client its own write (see
/// `ws.rs`). Validated (1–64 chars, alphanumeric/`_`/`-`) so an oversized or
/// garbage header can't bloat the persisted event payload; invalid -> `None`.
pub(crate) fn client_origin(headers: &HeaderMap) -> Option<&str> {
    headers
        .get("x-client-id")
        .and_then(|v| v.to_str().ok())
        .filter(|id| superstow_engine::validation::validate_client_id(id, "x-client-id").is_ok())
}

fn note_record_from_row(row: SealedNoteRow) -> NoteRecord {
    NoteRecord {
        note_id: row.note_id,
        meta: row.meta,
        meta_version: row.meta_version,
        access: Access::from(row.access),
        seal_key: row.seal_key,
        created_at: row.created_at,
        updated_at: row.updated_at,
        deleted_at: row.deleted_at,
        head_snapshot_id: row.head_snapshot_id,
        origin: row.origin_pairing_id.map(|pairing_id| AgentProvenance {
            pairing_id,
            model: row.origin_model,
            prompt_hint: row.origin_prompt_hint,
            session_id: row.origin_session_id,
        }),
        level_confirmed: row.level_confirmed,
    }
}

fn snapshot_from_row(row: &SnapshotRow) -> NoteSnapshot {
    NoteSnapshot {
        note_id: row.note_id.clone(),
        snapshot_id: row.snapshot_id.clone(),
        ciphertext: row.payload.clone(),
        seal_key: 0,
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
) -> ApiResult<Json<Vec<NoteRecord>>> {
    let rows = state
        .engine
        .list_sealed_notes(&ctx.account_id, query.include_deleted_flag())
        .await?;
    Ok(Json(rows.into_iter().map(note_record_from_row).collect()))
}

pub async fn create(
    State(state): State<AppState>,
    Extension(ctx): Extension<AuthContext>,
    Json(input): Json<NoteCreateInput>,
) -> ApiResult<(StatusCode, Json<NoteRecord>)> {
    super::account::require_key_wrap(&state, &ctx.account_id).await?;
    let row = state.engine.create_note(&ctx.account_id, input).await?;
    let sealed = state
        .engine
        .get_sealed_note(&ctx.account_id, &row.note_id)
        .await?
        .ok_or_else(|| ApiError::not_found("note not found"))?;
    Ok((StatusCode::CREATED, Json(note_record_from_row(sealed))))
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
    let mut out = snapshot_from_row(&snap);
    out.seal_key = state.engine.snapshot_seal_key(&snap.snapshot_id).await?;
    Ok(Json(out))
}

/// The most notes one `POST /api/v1/notes/heads` reads.
pub const MAX_HEADS_PER_REQUEST: usize = 100;
/// Roughly how much ciphertext one heads response carries. Past it the
/// response stops early and the client asks again for the rest, so a vault
/// of large notes cannot make one response hold a hundred of them.
pub const HEADS_RESPONSE_BUDGET: usize = 8 * 1024 * 1024;

#[derive(Debug, Deserialize)]
pub struct HeadsInput {
    pub note_ids: Vec<String>,
}

/// `POST /api/v1/notes/heads`: the head snapshot of several notes in one round
/// trip, so a browser searching its vault does not pay one request per note.
/// A note that does not exist, or is not this account's, is left out rather
/// than failing the rest, and a response that reaches its size budget stops
/// early; the caller sees which ids came back and asks again for the rest.
pub async fn get_snapshots(
    State(state): State<AppState>,
    Extension(ctx): Extension<AuthContext>,
    Json(input): Json<HeadsInput>,
) -> ApiResult<Json<Vec<NoteSnapshot>>> {
    if input.note_ids.len() > MAX_HEADS_PER_REQUEST {
        return Err(ApiError::invalid_input(format!(
            "at most {MAX_HEADS_PER_REQUEST} notes per request"
        )));
    }
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::with_capacity(input.note_ids.len());
    let mut bytes = 0;
    for note_id in &input.note_ids {
        if bytes >= HEADS_RESPONSE_BUDGET {
            break;
        }
        if !seen.insert(note_id.as_str()) {
            continue;
        }
        let Some(snap) = state
            .engine
            .get_head_snapshot(&ctx.account_id, note_id)
            .await?
        else {
            continue;
        };
        bytes += snap.payload.len();
        let mut wire = snapshot_from_row(&snap);
        wire.seal_key = state.engine.snapshot_seal_key(&snap.snapshot_id).await?;
        out.push(wire);
    }
    Ok(Json(out))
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
    let mut out = snapshot_from_row(&snap);
    out.seal_key = state.engine.snapshot_seal_key(&snap.snapshot_id).await?;
    Ok(Json(out))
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
