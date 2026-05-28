//! Health check endpoint. No auth required — used by reverse proxies and
//! uptime monitors to verify the binary is running and DB is reachable.

use axum::{extract::State, Json};
use mondview_db::ping;

use crate::state::AppState;
use crate::wire::HealthResponse;

pub async fn get(State(state): State<AppState>) -> Json<HealthResponse> {
    let db = if ping(&state.db).await { "ok" } else { "error" };
    Json(HealthResponse {
        status: "ok",
        version: env!("CARGO_PKG_VERSION"),
        db,
    })
}
