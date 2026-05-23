//! HTTP entrypoint for mondview. Routes wired here are the same set the
//! frozen `apps/web/src/lib/api/types.ts` contract describes — the
//! TypeScript client and this Rust server implement the same wire format.

#![forbid(unsafe_code)]

pub mod auth;
pub mod error;
pub mod event_bus;
pub mod rate_limit;
pub mod routes;
pub mod state;
pub mod wire;
pub mod ws;

use axum::{
    middleware as axum_middleware,
    routing::{delete, get, patch, post},
    Router,
};

pub use state::AppState;

/// Build the public-facing API router. The `tests` integration harness
/// uses this directly via `tower::ServiceExt::oneshot`; the binary wraps
/// it with the static-asset router and listens on a port.
pub fn build_router(state: AppState) -> Router {
    let authed = Router::new()
        .route("/api/v1/account", get(routes::account::get))
        .route("/api/v1/account/notes", get(routes::notes::list))
        .route("/api/v1/sessions", get(routes::sessions::list))
        .route("/api/v1/sessions/:id", delete(routes::sessions::delete))
        .route("/api/v1/notes", post(routes::notes::create))
        .route(
            "/api/v1/notes/:id",
            get(routes::notes::get_snapshot)
                .patch(routes::notes::patch)
                .delete(routes::notes::delete),
        )
        .route(
            "/api/v1/notes/:id/metadata",
            patch(routes::notes::patch_metadata),
        )
        .route("/api/v1/notes/:id/ops", get(routes::notes::list_ops))
        .route("/api/v1/notes/:id/restore", post(routes::notes::restore))
        .route("/api/v1/notes/:id/permanent", delete(routes::notes::purge))
        .route("/api/v1/account/proposals", get(routes::proposals::list))
        .route(
            "/api/v1/proposals/:id/accept",
            post(routes::proposals::accept),
        )
        .route(
            "/api/v1/proposals/:id/reject",
            post(routes::proposals::reject),
        )
        .route("/api/v1/proposals/:id", delete(routes::proposals::dismiss))
        .route("/api/v1/proposals/:id/undo", post(routes::proposals::undo))
        .route("/api/v1/ws", get(ws::handler))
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
