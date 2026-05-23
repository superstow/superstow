//! HTTP entrypoint for mondview. Routes wired here are the same set the
//! frozen `apps/web/src/lib/api/types.ts` contract describes — the
//! TypeScript client and this Rust server implement the same wire format.

#![forbid(unsafe_code)]

pub mod auth;
pub mod error;
pub mod rate_limit;
pub mod routes;
pub mod state;
pub mod wire;

use axum::{
    middleware as axum_middleware,
    routing::{delete, get, post},
    Router,
};

pub use state::AppState;

/// Build the public-facing API router. The `tests` integration harness
/// uses this directly via `tower::ServiceExt::oneshot`; the binary wraps
/// it with the static-asset router and listens on a port.
pub fn build_router(state: AppState) -> Router {
    let authed = Router::new()
        .route("/api/v1/account", get(routes::account::get))
        .route("/api/v1/sessions", get(routes::sessions::list))
        .route("/api/v1/sessions/:id", delete(routes::sessions::delete))
        .route_layer(axum_middleware::from_fn_with_state(
            state.clone(),
            auth::middleware,
        ));

    let public = Router::new()
        .route("/api/v1/auth/signup", post(routes::auth::signup))
        .route("/api/v1/auth/login-params", get(routes::auth::login_params))
        .route("/api/v1/auth/login", post(routes::auth::login));

    Router::new().merge(public).merge(authed).with_state(state)
}
