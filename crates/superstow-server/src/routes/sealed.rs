//! Sealed vault documents and the atomic batch.
//!
//! The browser keeps its declared folders and access rules in sealed
//! documents, and plans folder moves, deletes and restores itself, sending
//! them here as one batch. The server checks versions and stores bytes.

use axum::{extract::State, http::HeaderMap, Extension, Json};
use superstow_db::sealed::DocName;
use superstow_engine::sealed::BatchInput;

use crate::auth::AuthContext;
use crate::error::ApiResult;
use crate::state::AppState;
use crate::wire::{BatchDocResult, BatchNoteResult, BatchResponse, VaultDoc};
use crate::write_allowance::MeteredJson;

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
    MeteredJson(input): MeteredJson<BatchInput>,
) -> ApiResult<Json<BatchResponse>> {
    state.engine.require_key_wrap(&ctx.account_id).await?;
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
