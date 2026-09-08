//! HTTP entrypoint for mondview. Routes wired here are the same set the
//! frozen `apps/web/src/lib/api/types.ts` contract describes — the
//! TypeScript client and this Rust server implement the same wire format.

#![forbid(unsafe_code)]

pub mod at_rest;
pub mod auth;
pub mod error;
pub mod event_bus;
pub mod oauth;
pub mod provision;
pub mod rate_limit;
pub mod relay;
pub mod routes;
pub mod state;
pub mod tenants;
pub mod wire;
pub mod ws;

use std::path::PathBuf;

use axum::{
    middleware as axum_middleware,
    routing::{delete, get, patch, post, put},
    Router,
};
use tower_http::services::ServeDir;

pub use relay::{build_relay_router, RelayState};
pub use state::AppState;
pub use tenants::{TenantHandle, TenantMap};

/// Build the API-only router. The integration tests use this directly via
/// `tower::ServiceExt::oneshot`. Production callers should use
/// [`build_full_router`] to also get static-asset serving.
pub fn build_router(state: AppState) -> Router {
    let authed = Router::new()
        .route("/api/v1/account", get(routes::account::get))
        .route("/api/v1/account/notes", get(routes::notes::list))
        .route("/api/v1/account/notes/search", get(routes::notes::search))
        .route("/api/v1/account/proposals", get(routes::proposals::list))
        .route(
            "/api/v1/account/embeddings/status",
            get(routes::embeddings::status),
        )
        .route("/api/v1/sessions", get(routes::sessions::list))
        .route("/api/v1/sessions/:id", delete(routes::sessions::delete))
        .route(
            "/api/v1/folders/settings",
            get(routes::folder_settings::list).put(routes::folder_settings::upsert),
        )
        .route(
            "/api/v1/folders/settings/sharing",
            put(routes::folder_settings::set_sharing),
        )
        .route(
            "/api/v1/folders/settings/*folder_path",
            delete(routes::folder_settings::delete),
        )
        .route(
            "/api/v1/folders/dirs",
            get(routes::folders::list).put(routes::folders::upsert),
        )
        .route(
            "/api/v1/folders/dirs/*folder_path",
            delete(routes::folders::delete),
        )
        .route("/api/v1/folders/dirs/move", post(routes::folders::move_dir))
        .route(
            "/api/v1/folders/dirs/restore/*folder_path",
            post(routes::folders::restore),
        )
        .route(
            "/api/v1/folders/dirs/permanent/*folder_path",
            delete(routes::folders::purge),
        )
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
        .route("/api/v1/mcp/pairings", post(routes::mcp::create))
        .route("/api/v1/mcp/pairings", get(routes::mcp::list))
        .route(
            "/api/v1/mcp/pairings/:id",
            delete(routes::mcp::revoke).patch(routes::mcp::update_limits),
        )
        .route("/api/v1/mcp/pairings/:id/remint", post(routes::mcp::remint))
        .route("/api/v1/ws", get(ws::handler))
        .route_layer(axum_middleware::from_fn_with_state(
            state.clone(),
            auth::middleware,
        ));

    let public = Router::new()
        .route("/api/v1/auth/signup", post(routes::auth::signup))
        .route("/api/v1/auth/login-params", get(routes::auth::login_params))
        .route("/api/v1/auth/login", post(routes::auth::login))
        .route("/api/v1/site-config", get(routes::site_config::get))
        .route("/api/v1/health", get(routes::health::get));

    Router::new().merge(public).merge(authed).with_state(state)
}

/// Full production router: API routes + static file serving from `assets_path`.
///
/// When `assets_path` is `None`, falls back to the API-only router (dev mode).
/// The static file server is mounted as a fallback — API routes always win.
pub fn build_full_router(state: AppState, assets_path: Option<PathBuf>) -> Router {
    let api = build_router(state);
    match assets_path {
        None => api,
        Some(path) => api.fallback_service(ServeDir::new(path)),
    }
}
