//! Declared-folder endpoints: list / declare / trash / restore / purge.
//!
//! A folder is otherwise virtual (derived from `notes.path`); declaring one
//! lets it exist with no notes so the explorer can show it. Plaintext path,
//! account-scoped, idempotent.
//!
//! Deleting a folder soft-deletes the folder marker and every note under its
//! path prefix. Restore reverses that. Permanent delete hard-deletes the
//! folder marker itself (notes are purged independently by retention or by
//! the user from the trash bin).

use axum::{
    extract::{Path, Query, State},
    http::StatusCode,
    Extension, Json,
};
use mondview_db::{folders, notes, DbError};
use time::{format_description::well_known::Rfc3339, OffsetDateTime};

use crate::auth::AuthContext;
use crate::error::{ApiError, ApiResult};
use crate::routes::notes::validate_path;
use crate::state::AppState;
use crate::wire::{Folder, FolderDirMoveRequest, FolderListQuery, FolderUpsertRequest};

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
    validate_folder_path(&req.folder_path)?;
    folders::upsert(&state.db, &auth.account_id, &req.folder_path, &now_iso()).await?;
    Ok(Json(Folder {
        folder_path: req.folder_path,
        deleted_at: None,
    }))
}

/// Soft-delete a folder marker and cascade the soft-delete to every live note
/// under the folder path prefix. The folder update and note updates are one
/// transaction so a partial failure cannot leave notes live while the folder
/// marker is trashed (or vice versa).
pub async fn delete(
    State(state): State<AppState>,
    Extension(auth): Extension<AuthContext>,
    Path(folder_path): Path<String>,
) -> ApiResult<StatusCode> {
    let now = now_iso();
    let mut tx = state.db.begin().await.map_err(DbError::from)?;
    // Trash (creating one if needed) the folder marker — folders are usually
    // derived from note paths and have no declared row, so we must not 404 on a
    // missing marker; the cascade to the notes underneath is the real work.
    folders::trash(&mut *tx, &auth.account_id, &folder_path, &now).await?;
    notes::soft_delete_by_path_prefix(&mut *tx, &auth.account_id, &folder_path, &now).await?;
    tx.commit().await.map_err(DbError::from)?;
    Ok(StatusCode::NO_CONTENT)
}

/// Move (rename) a folder: rewrite the path prefix on every live note at or
/// under the folder AND move the marker, in one transaction, so a partial move
/// is impossible. Rejects moving a folder into its own subtree and moving onto
/// a path that is already an occupied folder.
pub async fn move_dir(
    State(state): State<AppState>,
    Extension(auth): Extension<AuthContext>,
    Json(req): Json<FolderDirMoveRequest>,
) -> ApiResult<Json<Folder>> {
    validate_folder_path(&req.from)?;
    validate_folder_path(&req.to)?;
    if req.from == req.to {
        return Err(ApiError::invalid_input("from and to must differ"));
    }
    if req.to.starts_with(&format!("{}/", req.from)) {
        return Err(ApiError::invalid_input(
            "cannot move a folder into its own subtree",
        ));
    }
    let now = now_iso();
    let mut tx = state.db.begin().await.map_err(DbError::from)?;
    // Conflict: the destination is already an occupied folder (a live marker, or
    // live notes already filed there).
    if folders::exists_live(&mut *tx, &auth.account_id, &req.to).await?
        || notes::count_live_under_prefix(&mut *tx, &auth.account_id, &req.to).await? > 0
    {
        return Err(ApiError::conflict(
            "a folder already exists at the target path",
        ));
    }
    notes::rename_by_path_prefix(&mut *tx, &auth.account_id, &req.from, &req.to, &now).await?;
    folders::delete_marker(&mut *tx, &auth.account_id, &req.from).await?;
    folders::upsert(&mut *tx, &auth.account_id, &req.to, &now).await?;
    tx.commit().await.map_err(DbError::from)?;
    Ok(Json(Folder {
        folder_path: req.to,
        deleted_at: None,
    }))
}

/// Restore a trashed folder marker and cascade the restore to every trashed
/// note under the folder path prefix. Runs atomically in one transaction.
pub async fn restore(
    State(state): State<AppState>,
    Extension(auth): Extension<AuthContext>,
    Path(folder_path): Path<String>,
) -> ApiResult<Json<Folder>> {
    let now = now_iso();
    let mut tx = state.db.begin().await.map_err(DbError::from)?;
    let restored = folders::restore(&mut *tx, &auth.account_id, &folder_path, &now).await?;
    if !restored {
        return Err(ApiError::not_found("folder not found"));
    }
    notes::restore_by_path_prefix(&mut *tx, &auth.account_id, &folder_path, &now).await?;
    tx.commit().await.map_err(DbError::from)?;
    let row = folders::list_for_account(&state.db, &auth.account_id, true)
        .await?
        .into_iter()
        .find(|r| r.folder_path == folder_path)
        .ok_or_else(|| ApiError::not_found("folder not found"))?;
    Ok(Json(Folder {
        folder_path: row.folder_path,
        deleted_at: row.deleted_at,
    }))
}

/// Hard-delete a trashed folder marker. Notes inside the folder remain in
/// trash and are purged by retention or by the user from the trash bin.
pub async fn purge(
    State(state): State<AppState>,
    Extension(auth): Extension<AuthContext>,
    Path(folder_path): Path<String>,
) -> ApiResult<StatusCode> {
    let purged = folders::purge(&state.db, &auth.account_id, &folder_path).await?;
    if !purged {
        return Err(ApiError::not_found("folder not found"));
    }
    Ok(StatusCode::NO_CONTENT)
}
