//! The narrow router a remote copy of the vault speaks.
//!
//! Health, the sync surface, and MCP. Not the notes REST API, not signup, not
//! a frontend bundle. Pairing bearers reach sync; OAuth for agents is a
//! later layer in front of `/mcp`.

use axum::extract::{Request, State};
use axum::http::StatusCode;
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::Router;
use mondview_mcp::McpState;

use crate::routes;
use crate::state::AppState;

/// API-only router for a remote copy: health + sync + MCP. No notes HTTP,
/// no login, no static assets.
pub fn build_relay_router(state: AppState, mcp: McpState) -> Router {
    let sync = mondview_sync::router(state.engine.clone())
        .route_layer(middleware::from_fn_with_state(state.clone(), pairing_auth));

    Router::new()
        .route("/api/v1/health", get(routes::health::get))
        .with_state(state)
        .nest("/api/v1/relay", sync)
        .merge(mondview_mcp::build_mcp_router(mcp))
}

/// Resolve a pairing bearer to an account and insert it for the sync
/// handlers. An OAuth token (anything that is not `id.secret`) is refused:
/// agents do not reach push/pull.
async fn pairing_auth(
    State(state): State<AppState>,
    mut req: Request,
    next: Next,
) -> Result<Response, Response> {
    let token = req
        .headers()
        .get(http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.strip_prefix("Bearer "))
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(unauthorized)?;

    let Some(dot) = token.find('.') else {
        return Err(unauthorized());
    };
    let pairing_id = &token[..dot];
    if pairing_id.is_empty() {
        return Err(unauthorized());
    }

    let row = state
        .engine
        .resolve_pairing(pairing_id)
        .await
        .map_err(|_| unauthorized())?
        .ok_or_else(unauthorized)?;
    if row.revoked_at.is_some() {
        return Err(unauthorized());
    }
    let hash = row.bearer_token_hash.as_deref().ok_or_else(unauthorized)?;
    if !mondview_core::verify_pairing_bearer(token, hash, pairing_id) {
        return Err(unauthorized());
    }

    req.extensions_mut()
        .insert(mondview_sync::AccountId(row.account_id));
    Ok(next.run(req).await)
}

fn unauthorized() -> Response {
    (StatusCode::UNAUTHORIZED, "unauthorized").into_response()
}
