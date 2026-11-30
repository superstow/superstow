use axum::{
    extract::{Path, State},
    http::StatusCode,
    Extension, Json,
};

use crate::auth::AuthContext;
use crate::error::{ApiError, ApiResult};
use crate::state::AppState;
use crate::wire::Session;

pub async fn list(
    State(state): State<AppState>,
    Extension(auth): Extension<AuthContext>,
) -> ApiResult<Json<Vec<Session>>> {
    let rows = state.engine.list_sessions(&auth.account_id).await?;
    let out = rows
        .into_iter()
        .map(|row| {
            let is_current = row.session_id == auth.session_id;
            Session::of(row, is_current)
        })
        .collect();
    Ok(Json(out))
}

pub async fn delete(
    State(state): State<AppState>,
    Extension(auth): Extension<AuthContext>,
    Path(session_id): Path<String>,
) -> ApiResult<StatusCode> {
    let deleted = state
        .engine
        .delete_session(&auth.account_id, &session_id)
        .await?;
    if !deleted {
        // Match the mock's vague behaviour: a session that doesn't exist
        // and one that belongs to another account look the same.
        return Err(ApiError::not_found("session not found"));
    }
    Ok(StatusCode::NO_CONTENT)
}
