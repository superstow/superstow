//! Folder-to-project binding endpoints: list bindings, set/clear the project a
//! folder is promoted to.
//!
//! A binding promotes a folder to a `type: project` note; notes under the
//! folder belong to that project by default (resolved longest-prefix). Setting
//! a binding never writes into a note's frontmatter — membership is derived, so
//! reassigning a folder is one row. Explicit, per-folder, reversible.

use axum::{
    extract::{Path, State},
    http::StatusCode,
    Extension, Json,
};
use mondview_db::{folder_projects, notes, NoteType};
use time::{format_description::well_known::Rfc3339, OffsetDateTime};

use crate::auth::AuthContext;
use crate::error::{ApiError, ApiResult};
use crate::routes::notes::validate_path;
use crate::state::AppState;
use crate::wire::{FolderProject, FolderProjectUpsertRequest};

fn now_iso() -> String {
    OffsetDateTime::now_utc()
        .format(&Rfc3339)
        .expect("Rfc3339 formatting is infallible")
}

/// Reject folder paths that aren't valid note-path prefixes. Like a folder
/// setting, a binding must name a non-empty folder.
fn validate_folder_path(folder_path: &str) -> ApiResult<()> {
    if folder_path.is_empty() {
        return Err(ApiError::invalid_input("folder_path: must not be empty"));
    }
    validate_path(Some(folder_path))
}

pub async fn list(
    State(state): State<AppState>,
    Extension(auth): Extension<AuthContext>,
) -> ApiResult<Json<Vec<FolderProject>>> {
    let rows = folder_projects::list_for_account(&state.db, &auth.account_id).await?;
    let out = rows
        .into_iter()
        .map(|row| FolderProject {
            folder_path: row.folder_path,
            project_note_id: row.project_note_id,
        })
        .collect();
    Ok(Json(out))
}

pub async fn upsert(
    State(state): State<AppState>,
    Extension(auth): Extension<AuthContext>,
    Json(req): Json<FolderProjectUpsertRequest>,
) -> ApiResult<Json<FolderProject>> {
    validate_folder_path(&req.folder_path)?;

    // The binding target must be an existing project note owned by this account
    // — the FK would otherwise surface as an opaque 500, and a non-project note
    // is a logic error worth a clean 400.
    let note = notes::get_by_id(&state.db, &req.project_note_id, &auth.account_id).await?;
    match note {
        // A soft-deleted note is treated as gone (the cascade only fires on a
        // hard purge, so a trashed project must not accept new bindings).
        None => return Err(ApiError::invalid_input("project_note_id: note not found")),
        Some(n) if n.deleted_at.is_some() => {
            return Err(ApiError::invalid_input("project_note_id: note not found"));
        }
        Some(n) if n.note_type.0 != NoteType::PROJECT => {
            return Err(ApiError::invalid_input(
                "project_note_id: note is not a project",
            ));
        }
        Some(_) => {}
    }

    folder_projects::upsert(
        &state.db,
        &auth.account_id,
        &req.folder_path,
        &req.project_note_id,
        &now_iso(),
    )
    .await?;
    Ok(Json(FolderProject {
        folder_path: req.folder_path,
        project_note_id: req.project_note_id,
    }))
}

pub async fn delete(
    State(state): State<AppState>,
    Extension(auth): Extension<AuthContext>,
    Path(folder_path): Path<String>,
) -> ApiResult<StatusCode> {
    let deleted = folder_projects::delete(&state.db, &auth.account_id, &folder_path).await?;
    if !deleted {
        return Err(ApiError::not_found("folder project binding not found"));
    }
    Ok(StatusCode::NO_CONTENT)
}
