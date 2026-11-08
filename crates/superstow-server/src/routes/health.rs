//! Health check endpoint. No auth required — used by reverse proxies and
//! uptime monitors to verify the binary is running and DB is reachable.
//!
//! Answers 503 when the database is unreachable, so a plain status check is
//! enough to tell. `commit` is the git commit the binary was built from (set by
//! the release build through `SUPERSTOW_BUILD_COMMIT`), so a deploy can confirm
//! the new build is the one answering; it is `null` in a local build.

use crate::state::AppState;
use crate::wire::HealthResponse;
use axum::{extract::State, http::StatusCode, Json};

/// The commit this binary was built from, if the build said.
const BUILD_COMMIT: Option<&str> = option_env!("SUPERSTOW_BUILD_COMMIT");

pub async fn get(State(state): State<AppState>) -> (StatusCode, Json<HealthResponse>) {
    let db_ok = state.engine.ping().await;
    let status = if db_ok {
        StatusCode::OK
    } else {
        StatusCode::SERVICE_UNAVAILABLE
    };
    (
        status,
        Json(HealthResponse {
            status: if db_ok { "ok" } else { "error" },
            version: env!("CARGO_PKG_VERSION"),
            commit: BUILD_COMMIT.filter(|c| !c.is_empty()),
            db: if db_ok { "ok" } else { "error" },
        }),
    )
}
