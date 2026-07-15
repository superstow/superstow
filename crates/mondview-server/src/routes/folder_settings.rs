//! Folder-settings endpoints: list folders' settings, set/clear the
//! trusted-folder (auto-accept) flag.
//!
//! A trusted folder opts its contents into review-queue bypass: an MCP
//! proposal targeting it is auto-accepted server-side instead of landing in
//! the pending queue. Off by default; explicit, per-folder, reversible.
//! Validation + persistence live in [`mondview_engine::Engine`].

use axum::{
    extract::{Path, State},
    http::StatusCode,
    Extension, Json,
};
use mondview_db::folder_settings;

use crate::auth::AuthContext;
use crate::error::{ApiError, ApiResult};
use crate::state::AppState;
use crate::wire::{FolderSetting, FolderSettingUpsertRequest};

pub async fn list(
    State(state): State<AppState>,
    Extension(auth): Extension<AuthContext>,
) -> ApiResult<Json<Vec<FolderSetting>>> {
    let rows = folder_settings::list_for_account(&state.db, &auth.account_id).await?;
    let out = rows
        .into_iter()
        .map(|row| FolderSetting {
            folder_path: row.folder_path,
            auto_accept: row.auto_accept,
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
        .upsert_folder_setting(&auth.account_id, &req.folder_path, req.auto_accept)
        .await?;
    Ok(Json(FolderSetting {
        folder_path: req.folder_path,
        auto_accept: req.auto_accept,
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
