//! Agent access endpoints: list the rules, and set or clear the level on a
//! folder or a single note.
//!
//! One route for both kinds of rule. `kind` on the request says whether the key
//! is a folder path or a note path; nothing else about the shape differs.
//! Validation and persistence live in [`remstow_engine::Engine`].

use axum::{
    extract::{Path, State},
    http::StatusCode,
    Extension, Json,
};
use remstow_db::folder_settings::FolderSettingRow;

use crate::auth::AuthContext;
use crate::error::{ApiError, ApiResult};
use crate::state::AppState;
use crate::wire::{FolderAccessRequest, FolderSetting};

fn to_wire(row: FolderSettingRow) -> FolderSetting {
    FolderSetting {
        folder_path: row.folder_path,
        access: row.access,
        kind: row.kind,
    }
}

pub async fn list(
    State(state): State<AppState>,
    Extension(auth): Extension<AuthContext>,
) -> ApiResult<Json<Vec<FolderSetting>>> {
    let rows = state.engine.list_folder_settings(&auth.account_id).await?;
    Ok(Json(rows.into_iter().map(to_wire).collect()))
}

/// Set a rule's level, or clear it. Answers with the rule as it now stands, or
/// `null` once cleared, rather than echoing the request.
pub async fn set_access(
    State(state): State<AppState>,
    Extension(auth): Extension<AuthContext>,
    Json(req): Json<FolderAccessRequest>,
) -> ApiResult<Json<Option<FolderSetting>>> {
    let access = req.access.ok_or_else(|| {
        ApiError::invalid_input("access is required: private, shared, trusted, or null to clear")
    })?;
    state
        .engine
        .set_access(&auth.account_id, &req.folder_path, req.kind, access)
        .await?;
    let row = state
        .engine
        .list_folder_settings(&auth.account_id)
        .await?
        .into_iter()
        .find(|r| r.folder_path == req.folder_path);
    Ok(Json(row.map(to_wire)))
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
