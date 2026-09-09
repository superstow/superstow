//! Health check endpoint. No auth required — used by reverse proxies and
//! uptime monitors to verify the binary is running and DB is reachable.

use crate::state::AppState;
use crate::wire::HealthResponse;
use axum::{extract::State, Json};

pub async fn get(State(state): State<AppState>) -> Json<HealthResponse> {
    let db = if state.engine.ping().await {
        "ok"
    } else {
        "error"
    };
    Json(HealthResponse {
        status: "ok",
        version: env!("CARGO_PKG_VERSION"),
        db,
    })
}
