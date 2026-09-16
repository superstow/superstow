//! Sharing and trust endpoints: list the rules, set/clear the auto-accept
//! flag, and share a folder or a single note with agents.
//!
//! One set of routes for both kinds of rule. `kind` on the request says whether
//! the key is a folder path or a note path; nothing else about the shape
//! differs, and a second set of endpoints would have been the same handlers
//! with a constant baked in.
//!
//! A trusted folder opts its contents into review-queue bypass: an MCP
//! proposal targeting it is auto-accepted server-side instead of landing in
//! the pending queue. Off by default; explicit, per-folder, reversible.
//! Validation + persistence live in [`remstow_engine::Engine`].

use axum::{
    extract::{Path, State},
    http::StatusCode,
    Extension, Json,
};

use crate::auth::AuthContext;
use crate::error::{ApiError, ApiResult};
use crate::state::AppState;
use crate::wire::{FolderSetting, FolderSettingUpsertRequest, FolderSharingRequest};

pub async fn list(
    State(state): State<AppState>,
    Extension(auth): Extension<AuthContext>,
) -> ApiResult<Json<Vec<FolderSetting>>> {
    let rows = state.engine.list_folder_settings(&auth.account_id).await?;
    let out = rows
        .into_iter()
        .map(|row| FolderSetting {
            folder_path: row.folder_path,
            auto_accept: row.auto_accept,
            agent_readable: row.agent_readable,
            kind: row.kind,
        })
        .collect();
    Ok(Json(out))
}

pub async fn upsert(
    State(state): State<AppState>,
    Extension(auth): Extension<AuthContext>,
    Json(req): Json<FolderSettingUpsertRequest>,
) -> ApiResult<Json<FolderSetting>> {
    state
        .engine
        .upsert_folder_setting(
            &auth.account_id,
            &req.folder_path,
            req.auto_accept,
            req.kind,
        )
        .await?;
    read_back(&state, &auth.account_id, req.folder_path).await
}

/// Share a folder with agents, withhold it, or clear the opinion.
///
/// Separate from `upsert` rather than a field on it. The two settings are
/// independent, and folding them into one request would mean every trust change
/// had to restate the sharing decision and vice versa, with a stale client
/// silently reverting the other one.
pub async fn set_sharing(
    State(state): State<AppState>,
    Extension(auth): Extension<AuthContext>,
    Json(req): Json<FolderSharingRequest>,
) -> ApiResult<Json<FolderSetting>> {
    state
        .engine
        .set_folder_agent_readable(
            &auth.account_id,
            &req.folder_path,
            req.agent_readable,
            req.kind,
        )
        .await?;
    read_back(&state, &auth.account_id, req.folder_path).await
}

/// Return the row as it now stands, rather than echoing the request.
///
/// The two flags share a row, so echoing back only what was sent would report a
/// stale value for the other one to a client that then renders it.
async fn read_back(
    state: &AppState,
    account_id: &str,
    folder_path: String,
) -> ApiResult<Json<FolderSetting>> {
    let rows = state.engine.list_folder_settings(account_id).await?;
    let row = rows
        .into_iter()
        .find(|r| r.folder_path == folder_path)
        .ok_or_else(|| ApiError::not_found("folder setting not found"))?;
    Ok(Json(FolderSetting {
        folder_path: row.folder_path,
        auto_accept: row.auto_accept,
        agent_readable: row.agent_readable,
        kind: row.kind,
    }))
}

pub async fn delete(
    State(state): State<AppState>,
    Extension(auth): Extension<AuthContext>,
    Path(folder_path): Path<String>,
) -> ApiResult<StatusCode> {
    if state
        .engine
        .delete_folder_setting(&auth.account_id, &folder_path)
        .await?
    {
        Ok(StatusCode::NO_CONTENT)
    } else {
        Err(ApiError::not_found("folder setting not found"))
    }
}
