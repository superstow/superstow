//! Notes endpoints: list, create, get, get several, patch (body), ops, and a
//! note's earlier versions.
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
use superstow_db::history::KeptBy;
use superstow_engine::{HeadReader, NoteCreateInput, NotePatchInput, TakenHeads};

use crate::auth::AuthContext;
use crate::error::{ApiError, ApiResult};
use crate::state::AppState;
use crate::wire::{
    NoteListQuery, NoteOpsQuery, NoteRecord, NoteSnapshot, NoteVersion, NoteVersions,
    NoteVersionsQuery, Op,
};
use crate::write_allowance::MeteredJson;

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
    Ok(Json(rows.into_iter().map(NoteRecord::from).collect()))
}

pub async fn create(
    State(state): State<AppState>,
    Extension(ctx): Extension<AuthContext>,
    MeteredJson(input): MeteredJson<NoteCreateInput>,
) -> ApiResult<(StatusCode, Json<NoteRecord>)> {
    state.engine.require_key_wrap(&ctx.account_id).await?;
    let row = state.engine.create_note(&ctx.account_id, input).await?;
    let sealed = state
        .engine
        .get_sealed_note(&ctx.account_id, &row.note_id)
        .await?
        .ok_or_else(|| ApiError::not_found("note not found"))?;
    Ok((StatusCode::CREATED, Json(NoteRecord::from(sealed))))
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
    let mut out = NoteSnapshot::from(&snap);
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

/// The rules both heads routes read by, the browser's and the bridge's: at
/// most [`MAX_HEADS_PER_REQUEST`] ids, each read once however often it is
/// asked for, and a response that stops once it holds
/// [`HEADS_RESPONSE_BUDGET`] of ciphertext. `reader` says which notes may be
/// read; one that may not is left out, costs nothing and says nothing:
/// `remaining` holds only ids never looked at. However many notes are asked
/// for, the reads are a fixed few statements (see
/// [`superstow_engine::Engine::read_heads`]).
pub(crate) async fn take_heads(
    state: &AppState,
    account_id: &str,
    note_ids: &[String],
    reader: HeadReader,
) -> ApiResult<TakenHeads> {
    if note_ids.len() > MAX_HEADS_PER_REQUEST {
        return Err(ApiError::invalid_input(format!(
            "at most {MAX_HEADS_PER_REQUEST} notes per request"
        )));
    }
    Ok(state
        .engine
        .read_heads(account_id, note_ids, reader, HEADS_RESPONSE_BUDGET)
        .await?)
}

/// `POST /api/v1/notes/heads`: the head snapshot of several notes in one round
/// trip, so a browser searching its vault does not pay one request per note.
/// A note that does not exist, or is not this account's, is left out rather
/// than failing the rest, and a response that reaches its size budget stops
/// early (see [`take_heads`]).
///
/// The one difference from the bridge's heads route: this answers with the
/// heads alone, without `remaining`. The browser sees which ids came back and
/// asks again for the rest, so its response stays the bare list it reads.
pub async fn get_snapshots(
    State(state): State<AppState>,
    Extension(ctx): Extension<AuthContext>,
    Json(input): Json<HeadsInput>,
) -> ApiResult<Json<Vec<NoteSnapshot>>> {
    let taken = take_heads(
        &state,
        &ctx.account_id,
        &input.note_ids,
        HeadReader::Account,
    )
    .await?;
    Ok(Json(taken.heads.iter().map(NoteSnapshot::from).collect()))
}

pub async fn patch(
    State(state): State<AppState>,
    Extension(ctx): Extension<AuthContext>,
    Path(note_id): Path<String>,
    headers: HeaderMap,
    MeteredJson(input): MeteredJson<NotePatchInput>,
) -> ApiResult<Json<NoteSnapshot>> {
    state.engine.require_key_wrap(&ctx.account_id).await?;
    let origin = client_origin(&headers);
    let snap = state
        .engine
        .patch_note(&ctx.account_id, &note_id, input, origin)
        .await?;
    let mut out = NoteSnapshot::from(&snap);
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
    Ok(Json(rows.iter().map(Op::from).collect()))
}

/// How many versions one page of a note's history holds when the request does
/// not say, and at most.
const VERSIONS_PAGE: usize = 200;
const MAX_VERSIONS_PAGE: usize = 500;

/// `GET /api/v1/notes/:id/versions`: the note's earlier versions, newest
/// first, a page at a time: ids and times, never a body. What is listed is
/// what the history rule keeps for the account's plan (see
/// `superstow_db::history::list_versions`). Another account's note, or one in
/// the trash, is a 404.
pub async fn list_versions(
    State(state): State<AppState>,
    Extension(ctx): Extension<AuthContext>,
    Path(note_id): Path<String>,
    Query(query): Query<NoteVersionsQuery>,
) -> ApiResult<Json<NoteVersions>> {
    let history = state
        .engine
        .note_history(&ctx.account_id, &note_id)
        .await?
        .ok_or_else(|| ApiError::not_found("note not found"))?;
    let limit = query
        .limit
        .unwrap_or(VERSIONS_PAGE)
        .clamp(1, MAX_VERSIONS_PAGE);
    // Times compare as text, the order the list was read in.
    let mut rest = history
        .versions
        .into_iter()
        .filter(|v| {
            query
                .before
                .as_deref()
                .is_none_or(|b| v.created_at.as_str() < b)
        })
        .peekable();
    let versions: Vec<NoteVersion> = rest.by_ref().take(limit).map(NoteVersion::from).collect();
    let next = rest
        .peek()
        .and(versions.last())
        .map(|v| v.created_at.clone());
    let retention = &superstow_engine::billing::HISTORY_RETENTION;
    let (kept_by, kept_days) = match history.kept_by {
        Some(KeptBy::Free) => (Some("free"), Some(retention.free.per_day.whole_days())),
        Some(KeptBy::Paid) => (Some("paid"), Some(retention.paid.per_day.whole_days())),
        None => (None, None),
    };
    Ok(Json(NoteVersions {
        versions,
        next,
        session_gap_seconds: retention.session_gap.whole_seconds(),
        kept_by,
        kept_days,
    }))
}

/// `GET /api/v1/notes/:id/versions/:snapshot_id`: one earlier version, sealed,
/// as the heads route answers a head, with the key it was sealed under. The
/// browser opens it. A snapshot of another note, or of another account's, is
/// a 404.
pub async fn get_version(
    State(state): State<AppState>,
    Extension(ctx): Extension<AuthContext>,
    Path((note_id, snapshot_id)): Path<(String, String)>,
) -> ApiResult<Json<NoteSnapshot>> {
    let snap = state
        .engine
        .get_note_version(&ctx.account_id, &note_id, &snapshot_id)
        .await?
        .ok_or_else(|| ApiError::not_found("version not found"))?;
    Ok(Json(NoteSnapshot::from(&snap)))
}
