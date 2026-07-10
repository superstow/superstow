//! Notes endpoints: list, create, get, patch, metadata-patch, ops,
//! delete, restore, permanent-delete.

use std::sync::Arc;

use axum::{
    extract::{Extension, Path, Query, State},
    http::{HeaderMap, StatusCode},
    Json,
};
use mondview_core::{new_note_id, new_op_id, new_snapshot_id};
use mondview_db::{
    events, notes,
    notes::{force_update_metadata, MetadataPatch, NoteRow},
    ops,
    ops::OpRow,
    snapshots,
    snapshots::SnapshotRow,
};
use serde_json::Value;
use time::{format_description::well_known::Rfc3339, OffsetDateTime};

use crate::auth::AuthContext;
use crate::error::{ApiError, ApiResult};
use crate::state::AppState;
use crate::wire::{
    AgentProvenance, NoteCreateRequest, NoteListQuery, NoteMetadata, NoteMetadataPatchRequest,
    NoteOpsQuery, NotePatchRequest, NoteSearchQuery, NoteSnapshot, Op,
};

fn now_iso() -> String {
    OffsetDateTime::now_utc()
        .format(&Rfc3339)
        .expect("Rfc3339 formatting is infallible")
}

/// Number of most-recent events retained per account. The events table is a
/// ring buffer for WS replay, not an audit log — pruned after every write so
/// the high-frequency metadata-autosave path can't grow it without bound.
const EVENT_RING_CAPACITY: i64 = 1000;

/// The originating client id from the `x-client-id` request header, if any.
/// Stamped onto `note.updated` events so the WebSocket layer can avoid
/// echoing a client its own write (see `ws.rs`). Validated (1–64 chars,
/// alphanumeric/`_`/`-`) so an oversized/garbage header can't bloat the
/// persisted event payload or the broadcast; invalid -> treated as absent.
fn client_origin(headers: &HeaderMap) -> Option<&str> {
    headers
        .get("x-client-id")
        .and_then(|v| v.to_str().ok())
        .filter(|id| validate_client_id(id, "x-client-id").is_ok())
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
        title_ciphertext: row.title_ciphertext.clone(),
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
        ciphertext: row.ciphertext.clone(),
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

/// Validate a virtual note path.
///
/// Invariants: ≤ 512 chars; no control chars U+0000–U+001F; no leading or
/// trailing `/`; no empty segments; no `.` or `..` segments.
/// `None` (unset path) is always valid.
pub(crate) fn validate_path(path: Option<&str>) -> ApiResult<()> {
    let p = match path {
        None => return Ok(()),
        Some(p) => p,
    };
    if p.len() > 512 {
        return Err(ApiError::invalid_input("path: too long (max 512 chars)"));
    }
    if p.starts_with('/') || p.ends_with('/') {
        return Err(ApiError::invalid_input(
            "path: must not start or end with '/'",
        ));
    }
    if p.chars().any(|c| (c as u32) < 0x20) {
        return Err(ApiError::invalid_input(
            "path: must not contain control characters",
        ));
    }
    for segment in p.split('/') {
        if segment.is_empty() {
            return Err(ApiError::invalid_input(
                "path: must not contain empty segments",
            ));
        }
        if segment == ".." || segment == "." {
            return Err(ApiError::invalid_input(
                "path: segments '.' and '..' are not allowed",
            ));
        }
    }
    Ok(())
}

fn validate_frontmatter_value(val: &Value) -> ApiResult<()> {
    match val {
        Value::String(s) => {
            if s.len() > 2048 {
                return Err(ApiError::invalid_input(
                    "frontmatter: string value too long (max 2048 chars)",
                ));
            }
        }
        Value::Array(arr) => {
            if arr.len() > 32 {
                return Err(ApiError::invalid_input(
                    "frontmatter: array too long (max 32 items)",
                ));
            }
            for item in arr {
                match item {
                    Value::String(s) if s.len() <= 2048 => {}
                    Value::String(_) => {
                        return Err(ApiError::invalid_input(
                            "frontmatter: array item string too long (max 2048 chars)",
                        ))
                    }
                    _ => {
                        return Err(ApiError::invalid_input(
                            "frontmatter: array items must be strings",
                        ))
                    }
                }
            }
        }
        Value::Number(_) | Value::Bool(_) | Value::Null => {}
        Value::Object(_) => {
            return Err(ApiError::invalid_input(
                "frontmatter: nested objects are not allowed",
            ))
        }
    }
    Ok(())
}

/// A frontmatter key must be 1-64 chars, start with an ASCII letter or `_`
/// (the latter for the reserved `_legacy` carry-over), and otherwise contain
/// only letters, digits, `_`, `-`, or spaces. Hyphens and spaces are permitted
/// so notes imported from other markdown tools keep their property names
/// (e.g. `created-at`, `cover image`) verbatim rather than being rejected; the
/// rule stays strict enough to keep keys routing-safe and free of control
/// characters. Leading/trailing spaces are not allowed.
fn validate_frontmatter_key(key: &str) -> ApiResult<()> {
    if key.is_empty() || key.len() > 64 {
        return Err(ApiError::invalid_input(
            "frontmatter: key length must be 1-64 chars",
        ));
    }
    if key.starts_with(' ') || key.ends_with(' ') {
        return Err(ApiError::invalid_input(
            "frontmatter: key may not start or end with a space",
        ));
    }
    let mut chars = key.chars();
    match chars.next() {
        Some(c) if c.is_ascii_alphabetic() || c == '_' => {}
        _ => {
            return Err(ApiError::invalid_input(
                "frontmatter: key must start with an ASCII letter or underscore",
            ))
        }
    }
    if !chars.all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-' || c == ' ') {
        return Err(ApiError::invalid_input(
            "frontmatter: key may only contain letters, digits, underscores, hyphens, and spaces",
        ));
    }
    Ok(())
}

fn validate_frontmatter(fm: &Value) -> ApiResult<()> {
    let obj = fm
        .as_object()
        .ok_or_else(|| ApiError::invalid_input("frontmatter must be a JSON object"))?;
    for (key, val) in obj {
        validate_frontmatter_key(key)?;
        validate_frontmatter_value(val)?;
    }
    Ok(())
}

fn validate_structure(s: &Value) -> ApiResult<()> {
    let obj = s
        .as_object()
        .ok_or_else(|| ApiError::invalid_input("structure must be a JSON object"))?;
    let sections = obj
        .get("sections")
        .and_then(Value::as_array)
        .ok_or_else(|| ApiError::invalid_input("structure.sections must be an array"))?;
    if sections.len() > 1024 {
        return Err(ApiError::invalid_input(
            "structure: too many sections (max 1024)",
        ));
    }
    for section in sections {
        let sec_obj = section.as_object().ok_or_else(|| {
            ApiError::invalid_input("structure: each section must be a JSON object")
        })?;
        let paras = sec_obj
            .get("paragraphs")
            .and_then(Value::as_array)
            .ok_or_else(|| {
                ApiError::invalid_input("structure: section.paragraphs must be an array")
            })?;
        if paras.len() > 4096 {
            return Err(ApiError::invalid_input(
                "structure: too many paragraphs in a section (max 4096)",
            ));
        }
    }
    Ok(())
}

// ─── handlers ──────────────────────────────────────────────────────────────

pub async fn list(
    State(state): State<AppState>,
    Extension(ctx): Extension<AuthContext>,
    Query(query): Query<NoteListQuery>,
) -> ApiResult<Json<Vec<NoteMetadata>>> {
    let rows =
        notes::list_for_account(&state.db, &ctx.account_id, query.include_deleted_flag()).await?;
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
    let rows = notes::search(&state.db, &ctx.account_id, &q, limit).await?;
    let metadata: ApiResult<Vec<NoteMetadata>> = rows.iter().map(note_metadata_from_row).collect();
    Ok(Json(metadata?))
}

/// Validate a client-supplied ID: alphanumeric plus `_` and `-`, 1–64 chars.
fn validate_client_id(id: &str, field: &str) -> ApiResult<()> {
    if id.is_empty() || id.len() > 64 {
        return Err(ApiError::invalid_input(format!(
            "{field} length out of range (1–64)"
        )));
    }
    if !id
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
    {
        return Err(ApiError::invalid_input(format!(
            "{field} contains invalid characters (alphanumeric, '_', '-' only)"
        )));
    }
    Ok(())
}

pub async fn create(
    State(state): State<AppState>,
    Extension(ctx): Extension<AuthContext>,
    Json(req): Json<NoteCreateRequest>,
) -> ApiResult<(StatusCode, Json<NoteMetadata>)> {
    if req.initial_snapshot.ciphertext.is_empty() {
        return Err(ApiError::invalid_input(
            "initial_snapshot.ciphertext is required",
        ));
    }

    let now = now_iso();

    let note_id = match &req.note_id {
        Some(id) => {
            validate_client_id(id, "note_id")?;
            if notes::get_by_id(&state.db, id, &ctx.account_id)
                .await?
                .is_some()
            {
                return Err(ApiError::conflict("note_id already in use"));
            }
            id.clone()
        }
        None => new_note_id(),
    };

    let snapshot_id = match &req.initial_snapshot.snapshot_id {
        Some(id) => {
            validate_client_id(id, "snapshot_id")?;
            id.clone()
        }
        None => new_snapshot_id(),
    };

    let note_row = NoteRow {
        note_id: note_id.clone(),
        account_id: ctx.account_id.clone(),
        note_type: req.note_type.clone(),
        title_ciphertext: String::new(),
        path: None,
        frontmatter: "{}".to_string(),
        structure: None,
        created_at: now.clone(),
        updated_at: now.clone(),
        deleted_at: None,
        // Human-created note: no agent origin.
        origin_pairing_id: None,
        origin_model: None,
        origin_prompt_hint: None,
        origin_session_id: None,
    };
    notes::insert(&state.db, &note_row).await?;

    let snapshot_row = SnapshotRow {
        snapshot_id,
        note_id: note_id.clone(),
        ciphertext: req.initial_snapshot.ciphertext.clone(),
        nonce: req.initial_snapshot.nonce.clone(),
        associated_data: req.initial_snapshot.associated_data.clone(),
        op_count: req.initial_snapshot.op_count,
        created_at: now.clone(),
    };
    snapshots::insert(&state.db, &snapshot_row).await?;

    if !req.initial_ops.is_empty() {
        let op_rows: Vec<OpRow> = req
            .initial_ops
            .iter()
            .map(|o| OpRow {
                op_id: new_op_id(),
                note_id: note_id.clone(),
                account_id: ctx.account_id.clone(),
                kind: o.kind.clone(),
                payload_ciphertext: o.payload_ciphertext.clone(),
                nonce: o.nonce.clone(),
                associated_data: o.associated_data.clone(),
                created_at: now.clone(),
                pairing_id: None,
                model: None,
                prompt_hint: None,
                session_id: None,
            })
            .collect();
        ops::insert_batch(&state.db, &op_rows).await?;
    }

    let metadata = note_metadata_from_row(&note_row)?;
    Ok((StatusCode::CREATED, Json(metadata)))
}

pub async fn get_snapshot(
    State(state): State<AppState>,
    Extension(ctx): Extension<AuthContext>,
    Path(note_id): Path<String>,
) -> ApiResult<Json<NoteSnapshot>> {
    let snap = snapshots::get_latest_for_note(&state.db, &note_id, &ctx.account_id)
        .await?
        .ok_or_else(|| ApiError::not_found("note not found"))?;
    Ok(Json(snapshot_from_row(&snap)))
}

pub async fn patch(
    State(state): State<AppState>,
    Extension(ctx): Extension<AuthContext>,
    Path(note_id): Path<String>,
    headers: HeaderMap,
    Json(req): Json<NotePatchRequest>,
) -> ApiResult<Json<NoteSnapshot>> {
    if req.snapshot.snapshot_id.is_empty() {
        return Err(ApiError::invalid_input("snapshot.snapshot_id is required"));
    }
    if req.snapshot.ciphertext.is_empty() {
        return Err(ApiError::invalid_input("snapshot.ciphertext is required"));
    }
    if req.previous_snapshot_id.is_empty() {
        return Err(ApiError::invalid_input("previous_snapshot_id is required"));
    }

    let now = now_iso();

    // Ownership + alive check.
    let note = notes::get_by_id(&state.db, &note_id, &ctx.account_id)
        .await?
        .ok_or_else(|| ApiError::not_found("note not found"))?;
    if note.deleted_at.is_some() {
        return Err(ApiError::not_found("note not found"));
    }

    // Conflict detection: head snapshot must match what the client based its edit on.
    let head = snapshots::get_latest_for_note(&state.db, &note_id, &ctx.account_id)
        .await?
        .ok_or_else(|| ApiError::not_found("note not found"))?;
    if head.snapshot_id != req.previous_snapshot_id {
        return Err(ApiError::conflict(
            "note has been updated since this edit started",
        ));
    }

    let snapshot_row = SnapshotRow {
        snapshot_id: req.snapshot.snapshot_id.clone(),
        note_id: note_id.clone(),
        ciphertext: req.snapshot.ciphertext.clone(),
        nonce: req.snapshot.nonce.clone(),
        associated_data: req.snapshot.associated_data.clone(),
        op_count: req.snapshot.op_count,
        created_at: now.clone(),
    };
    snapshots::insert(&state.db, &snapshot_row).await?;

    if !req.ops.is_empty() {
        let op_rows: Vec<OpRow> = req
            .ops
            .iter()
            .map(|o| OpRow {
                op_id: new_op_id(),
                note_id: note_id.clone(),
                account_id: ctx.account_id.clone(),
                kind: o.kind.clone(),
                payload_ciphertext: o.payload_ciphertext.clone(),
                nonce: o.nonce.clone(),
                associated_data: o.associated_data.clone(),
                created_at: now.clone(),
                pairing_id: None,
                model: None,
                prompt_hint: None,
                session_id: None,
            })
            .collect();
        ops::insert_batch(&state.db, &op_rows).await?;
    }
    notes::touch_updated_at(&state.db, &note_id, &ctx.account_id, &now).await?;

    let event_payload = serde_json::json!({
        "type": "note.updated",
        "note_id": &note_id,
        "snapshot_id": &req.snapshot.snapshot_id,
        "origin": client_origin(&headers)
    });
    let payload_str = event_payload.to_string();
    events::insert(
        &state.db,
        &ctx.account_id,
        "note.updated",
        &payload_str,
        &now,
    )
    .await?;
    state
        .event_bus
        .publish(&ctx.account_id, Arc::new(payload_str));
    // Bound the per-account event ring buffer. Best-effort: a prune failure
    // must not fail the user's write.
    let _ = events::prune(&state.db, &ctx.account_id, EVENT_RING_CAPACITY).await;

    Ok(Json(snapshot_from_row(&snapshot_row)))
}

pub async fn patch_metadata(
    State(state): State<AppState>,
    Extension(ctx): Extension<AuthContext>,
    Path(note_id): Path<String>,
    headers: HeaderMap,
    Json(req): Json<NoteMetadataPatchRequest>,
) -> ApiResult<Json<NoteMetadata>> {
    // Validate inputs before touching the DB.
    if let Some(Some(path)) = &req.path {
        validate_path(Some(path))?;
    }
    if let Some(fm) = &req.frontmatter {
        validate_frontmatter(fm)?;
    }
    if let Some(Some(s)) = &req.structure {
        validate_structure(s)?;
    }

    let now = now_iso();

    // Ownership + alive check.
    let note = notes::get_by_id(&state.db, &note_id, &ctx.account_id)
        .await?
        .ok_or_else(|| ApiError::not_found("note not found"))?;
    if note.deleted_at.is_some() {
        return Err(ApiError::not_found("note not found"));
    }

    // Serialize optional JSON values to strings for the DB layer.
    let frontmatter_json: Option<String> = req.frontmatter.as_ref().map(|v| v.to_string());
    let structure_json: Option<Option<String>> = req
        .structure
        .as_ref()
        .map(|opt| opt.as_ref().map(|v| v.to_string()));

    let patch = MetadataPatch {
        note_type: req.note_type.clone(),
        path: req.path.as_ref().map(|opt| opt.as_deref()),
        frontmatter: frontmatter_json.as_deref(),
        structure: structure_json.as_ref().map(|opt| opt.as_deref()),
    };

    force_update_metadata(&state.db, &note_id, &ctx.account_id, &now, &patch).await?;

    // Notify other clients so they reconcile their optimistic metadata overlay.
    // No `snapshot_id` (the body is unchanged). `origin` lets the WS layer skip
    // echoing this write back to the tab that made it.
    let event_payload = serde_json::json!({
        "type": "note.updated",
        "note_id": &note_id,
        "origin": client_origin(&headers)
    })
    .to_string();
    events::insert(
        &state.db,
        &ctx.account_id,
        "note.updated",
        &event_payload,
        &now,
    )
    .await?;
    state
        .event_bus
        .publish(&ctx.account_id, Arc::new(event_payload));
    // Bound the per-account event ring buffer (best-effort — see `patch`).
    let _ = events::prune(&state.db, &ctx.account_id, EVENT_RING_CAPACITY).await;

    let updated = notes::get_by_id(&state.db, &note_id, &ctx.account_id)
        .await?
        .ok_or_else(|| ApiError::not_found("note not found"))?;
    note_metadata_from_row(&updated).map(Json)
}

pub async fn list_ops(
    State(state): State<AppState>,
    Extension(ctx): Extension<AuthContext>,
    Path(note_id): Path<String>,
    Query(query): Query<NoteOpsQuery>,
) -> ApiResult<Json<Vec<Op>>> {
    let since = query.since.as_deref().unwrap_or("");
    let rows = ops::list_since(&state.db, &note_id, &ctx.account_id, since).await?;
    Ok(Json(rows.iter().map(op_from_row).collect()))
}

pub async fn delete(
    State(state): State<AppState>,
    Extension(ctx): Extension<AuthContext>,
    Path(note_id): Path<String>,
) -> ApiResult<StatusCode> {
    let found = notes::soft_delete(&state.db, &note_id, &ctx.account_id, &now_iso()).await?;
    if found {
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
    let now = now_iso();
    let found = notes::restore(&state.db, &note_id, &ctx.account_id, &now).await?;
    if !found {
        return Err(ApiError::not_found("note not found"));
    }
    let row = notes::get_by_id(&state.db, &note_id, &ctx.account_id)
        .await?
        .ok_or_else(|| ApiError::not_found("note not found"))?;
    note_metadata_from_row(&row).map(Json)
}

pub async fn purge(
    State(state): State<AppState>,
    Extension(ctx): Extension<AuthContext>,
    Path(note_id): Path<String>,
) -> ApiResult<StatusCode> {
    let found = notes::purge(&state.db, &note_id, &ctx.account_id).await?;
    if found {
        Ok(StatusCode::NO_CONTENT)
    } else {
        Err(ApiError::not_found("note not found"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frontmatter_key_accepts_modeled_and_imported_keys() {
        for key in [
            "project",
            "related",
            "date",
            "_legacy",
            "created-at",
            "cover image",
            "tag_1",
        ] {
            assert!(
                validate_frontmatter_key(key).is_ok(),
                "should accept {key:?}"
            );
        }
    }

    #[test]
    fn frontmatter_key_rejects_unsafe_keys() {
        for key in [
            "",
            " leading",
            "trailing ",
            "1starts-with-digit",
            "-starts-with-hyphen",
            "has.dot",
            "has/slash",
            "emoji🙂",
            &"x".repeat(65),
        ] {
            assert!(
                validate_frontmatter_key(key).is_err(),
                "should reject {key:?}"
            );
        }
    }

    #[test]
    fn validate_frontmatter_accepts_hyphenated_keys_with_values() {
        let fm = serde_json::json!({
            "created-at": "2026-06-19",
            "cssclasses": ["wide", "two-col"],
            "_legacy": "{\"old\":\"x\"}"
        });
        assert!(validate_frontmatter(&fm).is_ok());
    }
}
