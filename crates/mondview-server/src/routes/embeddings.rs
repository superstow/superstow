use axum::{
    extract::{Extension, State},
    Json,
};
use serde::Serialize;

use mondview_db::embedding_jobs;

use crate::auth::AuthContext;
use crate::error::ApiResult;
use crate::state::AppState;

#[derive(Debug, Serialize)]
pub struct EmbeddingsStatus {
    pub pending: i64,
    pub indexed: i64,
}

pub async fn status(
    State(state): State<AppState>,
    Extension(ctx): Extension<AuthContext>,
) -> ApiResult<Json<EmbeddingsStatus>> {
    let pending = embedding_jobs::count_pending(&state.db, &ctx.account_id).await?;
    let indexed = embedding_jobs::count_indexed(&state.db, &ctx.account_id).await?;
    Ok(Json(EmbeddingsStatus { pending, indexed }))
}
