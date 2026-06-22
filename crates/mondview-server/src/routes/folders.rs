//! Declared-folder endpoints: list / declare / undeclare empty folders.
//!
//! A folder is otherwise virtual (derived from `notes.path`); declaring one
//! lets it exist with no notes so the explorer can show it. Plaintext path,
//! account-scoped, idempotent.

use axum::{
    extract::{Path, State},
    http::StatusCode,
    Extension, Json,
};
use mondview_db::folders;
use time::{format_description::well_known::Rfc3339, OffsetDateTime};

use crate::auth::AuthContext;
use crate::error::{ApiError, ApiResult};
use crate::routes::notes::validate_path;
use crate::state::AppState;
use crate::wire::{Folder, FolderUpsertRequest};

fn now_iso() -> String {
    OffsetDateTime::now_utc()
        .format(&Rfc3339)
        .expect("Rfc3339 formatting is infallible")
}

fn validate_folder_path(folder_path: &str) -> ApiResult<()> {
    if folder_path.is_empty() {
        return Err(ApiError::invalid_input("folder_path: must not be empty"));
    }
    validate_path(Some(folder_path))
}

pub async fn list(
    State(state): State<AppState>,
    Extension(auth): Extension<AuthContext>,
) -> ApiResult<Json<Vec<Folder>>> {
    let rows = folders::list_for_account(&state.db, &auth.account_id).await?;
    let out = rows
        .into_iter()
        .map(|row| Folder {
            folder_path: row.folder_path,
        })
        .collect();
    Ok(Json(out))
}

pub async fn upsert(
    State(state): State<AppState>,
    Extension(auth): Extension<AuthContext>,
    Json(req): Json<FolderUpsertRequest>,
) -> ApiResult<Json<Folder>> {
    validate_folder_path(&req.folder_path)?;
    folders::upsert(&state.db, &auth.account_id, &req.folder_path, &now_iso()).await?;
    Ok(Json(Folder {
        folder_path: req.folder_path,
    }))
}

pub async fn delete(
    State(state): State<AppState>,
    Extension(auth): Extension<AuthContext>,
    Path(folder_path): Path<String>,
) -> ApiResult<StatusCode> {
    let deleted = folders::delete(&state.db, &auth.account_id, &folder_path).await?;
    if !deleted {
        return Err(ApiError::not_found("folder not found"));
    }
    Ok(StatusCode::NO_CONTENT)
}
