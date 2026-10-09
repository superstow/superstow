//! HTTP entrypoint for remstow: the API and MCP surface the relay exposes.
//! Routes wired here are the same set the frozen
//! `apps/shell/src/lib/api/types.ts` contract describes — the TypeScript
//! client and this Rust server implement the same wire format.
//!
//! This server has no user interface. It once also served a browser bundle;
//! that client was cut, so nothing here falls back to static files.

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

use axum::{
    middleware as axum_middleware,
    routing::{delete, get, patch, post, put},
    Router,
};

pub use relay::{build_relay_router, RelayState};
pub use state::AppState;
pub use tenants::{TenantHandle, TenantMap};

/// Build the API + MCP router. The integration tests use this directly via
/// `tower::ServiceExt::oneshot`, and production uses the same one: this server
/// serves an API, never a user interface.
pub fn build_router(state: AppState) -> Router {
    let authed = Router::new()
        .route("/api/v1/account", get(routes::account::get))
        .route("/api/v1/account/key-wraps", get(routes::account::key_wraps))
        .route(
            "/api/v1/account/key-wraps/passphrase",
            put(routes::account::create_passphrase_wrap),
        )
        .route(
            "/api/v1/account/passphrase",
            post(routes::account::change_passphrase),
        )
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
