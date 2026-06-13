//! Folder-settings endpoints: list folders' settings, set/clear the
//! trusted-folder (auto-accept) flag.
//!
//! A trusted folder opts its contents into review-queue bypass: an MCP
//! proposal targeting it is auto-accepted server-side instead of landing in
//! the pending queue. Off by default; explicit, per-folder, reversible.

use axum::{
    extract::{Path, State},
    http::StatusCode,
    Extension, Json,
};
use mondview_db::folder_settings;
use time::{format_description::well_known::Rfc3339, OffsetDateTime};

use crate::auth::AuthContext;
use crate::error::{ApiError, ApiResult};
use crate::routes::notes::validate_path;
use crate::state::AppState;
use crate::wire::{FolderSetting, FolderSettingUpsertRequest};

fn now_iso() -> String {
    OffsetDateTime::now_utc()
        .format(&Rfc3339)
        .expect("Rfc3339 formatting is infallible")
}

/// Reject folder paths that aren't valid note-path prefixes. Unlike a note
/// path, a folder setting must name a non-empty folder.
fn validate_folder_path(folder_path: &str) -> ApiResult<()> {
    if folder_path.is_empty() {
        return Err(ApiError::invalid_input("folder_path: must not be empty"));
    }
    validate_path(Some(folder_path))
}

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
    validate_folder_path(&req.folder_path)?;
    folder_settings::upsert(
        &state.db,
        &auth.account_id,
        &req.folder_path,
        req.auto_accept,
        &now_iso(),
    )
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
    let deleted = folder_settings::delete(&state.db, &auth.account_id, &folder_path).await?;
    if !deleted {
        return Err(ApiError::not_found("folder setting not found"));
    }
    Ok(StatusCode::NO_CONTENT)
}
