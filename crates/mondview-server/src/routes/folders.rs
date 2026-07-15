//! Declared-folder endpoints: list / declare / trash / restore / purge.
//!
//! A folder is otherwise virtual (derived from `notes.path`); declaring one
//! lets it exist with no notes so the explorer can show it. The domain logic —
//! validation, the cascading delete/move/restore transactions — lives in
//! [`mondview_engine::Engine`]; these handlers extract, call, and map the result.

use axum::{
    extract::{Path, Query, State},
    http::StatusCode,
    Extension, Json,
};
use mondview_db::folders;

use crate::auth::AuthContext;
use crate::error::ApiResult;
use crate::state::AppState;
use crate::wire::{Folder, FolderDirMoveRequest, FolderListQuery, FolderUpsertRequest};

pub async fn list(
    State(state): State<AppState>,
    Extension(auth): Extension<AuthContext>,
    Query(query): Query<FolderListQuery>,
) -> ApiResult<Json<Vec<Folder>>> {
    let rows = folders::list_for_account(&state.db, &auth.account_id, query.include_deleted_flag())
        .await?;
    let out = rows
        .into_iter()
        .map(|row| Folder {
            folder_path: row.folder_path,
            deleted_at: row.deleted_at,
        })
        .collect();
    Ok(Json(out))
}

pub async fn upsert(
    State(state): State<AppState>,
    Extension(auth): Extension<AuthContext>,
    Json(req): Json<FolderUpsertRequest>,
) -> ApiResult<Json<Folder>> {
    state
        .engine
        .upsert_folder(&auth.account_id, &req.folder_path)
        .await?;
    Ok(Json(Folder {
        folder_path: req.folder_path,
        deleted_at: None,
    }))
}

pub async fn delete(
    State(state): State<AppState>,
    Extension(auth): Extension<AuthContext>,
    Path(folder_path): Path<String>,
) -> ApiResult<StatusCode> {
    state
        .engine
        .delete_folder(&auth.account_id, &folder_path)
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

pub async fn move_dir(
    State(state): State<AppState>,
    Extension(auth): Extension<AuthContext>,
    Json(req): Json<FolderDirMoveRequest>,
) -> ApiResult<Json<Folder>> {
    state
        .engine
        .move_folder(&auth.account_id, &req.from, &req.to)
        .await?;
    Ok(Json(Folder {
        folder_path: req.to,
        deleted_at: None,
    }))
}

pub async fn restore(
    State(state): State<AppState>,
    Extension(auth): Extension<AuthContext>,
    Path(folder_path): Path<String>,
) -> ApiResult<Json<Folder>> {
    let row = state
        .engine
        .restore_folder(&auth.account_id, &folder_path)
        .await?;
    Ok(Json(Folder {
        folder_path: row.folder_path,
        deleted_at: row.deleted_at,
    }))
}

pub async fn purge(
    State(state): State<AppState>,
    Extension(auth): Extension<AuthContext>,
    Path(folder_path): Path<String>,
) -> ApiResult<StatusCode> {
    if state
        .engine
        .purge_folder(&auth.account_id, &folder_path)
        .await?
    {
        Ok(StatusCode::NO_CONTENT)
    } else {
        Err(crate::error::ApiError::not_found("folder not found"))
    }
}
