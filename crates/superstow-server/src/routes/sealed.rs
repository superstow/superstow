//! Sealed vault documents, the atomic batch, and the one-shot legacy upgrade.
//!
//! The browser keeps its declared folders and access rules in sealed
//! documents, and plans folder moves, deletes and restores itself, sending
//! them here as one batch. The server checks versions and stores bytes.

use axum::{
    extract::State,
    http::{HeaderMap, StatusCode},
    Extension, Json,
};
use superstow_db::sealed::DocName;
use superstow_engine::sealed::BatchInput;

use crate::auth::AuthContext;
use crate::error::ApiResult;
use crate::state::AppState;
use crate::wire::{
    BatchDocResult, BatchNoteResult, BatchResponse, LegacyFolder, LegacyMetadataResponse,
    LegacyNote, LegacyRule, VaultDoc,
};

use super::notes::client_origin;

/// `GET /api/v1/vault-docs`: every sealed document the account holds.
pub async fn list_docs(
    State(state): State<AppState>,
    Extension(ctx): Extension<AuthContext>,
) -> ApiResult<Json<Vec<VaultDoc>>> {
    let rows = state.engine.list_vault_docs(&ctx.account_id).await?;
    let docs = rows
        .into_iter()
        .filter_map(|row| {
            // The table's CHECK keeps the names to the known set.
            DocName::parse(&row.name).map(|name| VaultDoc {
                name,
                payload: row.payload,
                version: row.version,
                updated_at: row.updated_at,
            })
        })
        .collect();
    Ok(Json(docs))
}

/// `POST /api/v1/notes/batch`: several note changes and document writes, all
/// or nothing. 409 names every stale note and document.
pub async fn batch(
    State(state): State<AppState>,
    Extension(ctx): Extension<AuthContext>,
    headers: HeaderMap,
    Json(input): Json<BatchInput>,
) -> ApiResult<Json<BatchResponse>> {
    super::account::require_key_wrap(&state, &ctx.account_id).await?;
    let result = state
        .engine
        .apply_batch(&ctx.account_id, input, client_origin(&headers))
        .await?;
    Ok(Json(BatchResponse {
        notes: result
            .notes
            .into_iter()
            .map(|(note_id, meta_version)| BatchNoteResult {
                note_id,
                meta_version,
            })
            .collect(),
        docs: result
            .docs
            .into_iter()
            .map(|(name, version)| BatchDocResult { name, version })
            .collect(),
    }))
}

/// `GET /api/v1/account/legacy-metadata`: readable metadata left from before
/// sealing, for the browser to seal once. Empty on a sealed account.
pub async fn legacy(
    State(state): State<AppState>,
    Extension(ctx): Extension<AuthContext>,
) -> ApiResult<Json<LegacyMetadataResponse>> {
    let legacy = state.engine.list_legacy_metadata(&ctx.account_id).await?;
    let notes = legacy
        .notes
        .into_iter()
        .map(|n| {
            Ok(LegacyNote {
                note_id: n.note_id,
                path: n.path,
                frontmatter: serde_json::from_str(&n.frontmatter)?,
                structure: n
                    .structure
                    .as_deref()
                    .map(serde_json::from_str)
                    .transpose()?,
            })
        })
        .collect::<Result<Vec<_>, serde_json::Error>>()?;
    Ok(Json(LegacyMetadataResponse {
        notes,
        folders: legacy
            .folders
            .into_iter()
            .map(|f| LegacyFolder {
                folder_path: f.folder_path,
                deleted_at: f.deleted_at,
            })
            .collect(),
        rules: legacy
            .rules
            .into_iter()
            .map(|r| LegacyRule {
                folder_path: r.folder_path,
                access: r.access,
                kind: r.kind,
            })
            .collect(),
    }))
}

/// `DELETE /api/v1/account/legacy-metadata`: drop the readable folder markers
/// and rules once the browser has sealed them. Note rows clear their own
/// plaintext when their `meta` is written.
pub async fn clear_legacy(
    State(state): State<AppState>,
    Extension(ctx): Extension<AuthContext>,
) -> ApiResult<StatusCode> {
    state.engine.clear_legacy_metadata(&ctx.account_id).await?;
    Ok(StatusCode::NO_CONTENT)
}
