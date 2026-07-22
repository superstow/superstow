use axum::{
    extract::{Extension, State},
    Json,
};
use serde::Serialize;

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
    // `embeddings_status` wraps the same two `embedding_jobs` counters this
    // endpoint has always used. Deliberately NOT `vault_summary`, whose
    // `indexed` counts the embeddings TABLE instead; the two disagree on that
    // half (they share the pending counter).
    let (pending, indexed) = state.engine.embeddings_status(&ctx.account_id).await?;
    Ok(Json(EmbeddingsStatus { pending, indexed }))
}
