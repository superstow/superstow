//! HTTP entrypoint for superstow: the API the web app stores and syncs through.
//! Routes wired here are the same set `apps/shell/src/lib/api/types.ts`
//! describes — the TypeScript client and this Rust server implement the same
//! wire format.
//!
//! This server has no user interface and serves no static files.

#![forbid(unsafe_code)]

pub mod auth;
pub mod billing;
pub mod client_ip;
pub mod error;
pub mod event_bus;
pub mod push;
pub mod rate_limit;
pub mod routes;
pub mod state;
pub mod wire;
pub mod write_allowance;
pub mod ws;

use axum::{
    extract::DefaultBodyLimit,
    middleware as axum_middleware,
    routing::{delete, get, post, put},
    Router,
};

pub use state::AppState;

/// The largest batch body accepted: the engine's own per-record caps bound
/// what is inside it.
const BATCH_BODY_LIMIT: usize = 32 * 1024 * 1024;
/// One note write: its sealed body, the ops that produced it (a large paste is
/// about as big again) and its sealed metadata, each held to the engine's own
/// caps, plus room for the JSON around them. Without this the notes routes
/// and a proposal's accept keep axum's 2 MB default, far below the 8 MB body
/// the engine stores.
const NOTE_BODY_LIMIT: usize = 2 * superstow_engine::sealed::MAX_SNAPSHOT_BYTES
    + superstow_engine::sealed::MAX_META_BYTES
    + 256 * 1024;
/// A login body is an account number, a 64 character hash and a flag; a few
/// KB is plenty, and a bigger body is refused before it is read.
const LOGIN_BODY_LIMIT: usize = 4 * 1024;

/// Build the API router. The integration tests use this directly via
/// `tower::ServiceExt::oneshot`, and production uses the same one: this server
/// serves an API, never a user interface.
pub fn build_router(state: AppState) -> Router {
    let authed = Router::new()
        .route(
            "/api/v1/account",
            get(routes::account::get).delete(routes::billing::delete_account),
        )
        .route("/api/v1/billing", get(routes::billing::summary))
        .route("/api/v1/billing/checkout", post(routes::billing::checkout))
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
        .route("/api/v1/account/proposals", get(routes::proposals::list))
        .route("/api/v1/sessions", get(routes::sessions::list))
        .route("/api/v1/sessions/:id", delete(routes::sessions::delete))
        .route("/api/v1/vault-docs", get(routes::sealed::list_docs))
        .route(
            "/api/v1/notes",
            post(routes::notes::create).layer(DefaultBodyLimit::max(NOTE_BODY_LIMIT)),
        )
        .route(
            "/api/v1/notes/batch",
            // A folder move carries one sealed record per note, which passes axum's 2 MB default on a large folder.
            post(routes::sealed::batch).layer(DefaultBodyLimit::max(BATCH_BODY_LIMIT)),
        )
        .route("/api/v1/notes/heads", post(routes::notes::get_snapshots))
        .route(
            "/api/v1/notes/:id",
            get(routes::notes::get_snapshot)
                .patch(routes::notes::patch)
                .layer(DefaultBodyLimit::max(NOTE_BODY_LIMIT)),
        )
        .route("/api/v1/notes/:id/ops", get(routes::notes::list_ops))
        .route(
            "/api/v1/notes/:id/versions",
            get(routes::notes::list_versions),
        )
        .route(
            "/api/v1/notes/:id/versions/:snapshot_id",
            get(routes::notes::get_version),
        )
        .route(
            "/api/v1/proposals/:id/accept",
            // An accepted edit carries a whole note body, as a save does.
            post(routes::proposals::accept).layer(DefaultBodyLimit::max(NOTE_BODY_LIMIT)),
        )
        .route(
            "/api/v1/proposals/:id/reject",
            post(routes::proposals::reject),
        )
        .route("/api/v1/proposals/:id", delete(routes::proposals::dismiss))
        .route("/api/v1/proposals/:id/undo", post(routes::proposals::undo))
        .route("/api/v1/ws", get(ws::handler))
        .route("/api/v1/push", get(routes::push::get))
        .route(
            "/api/v1/push/subscription",
            put(routes::push::save).delete(routes::push::delete),
        )
        .route("/api/v1/push/test", post(routes::push::test))
        .route("/api/v1/bridges", get(routes::bridge::list))
        .route(
            "/api/v1/bridges/:id",
            delete(routes::bridge::revoke).patch(routes::bridge::rename),
        )
        .route(
            "/api/v1/bridges/requests",
            get(routes::bridge::find_requests),
        )
        .route(
            "/api/v1/bridges/requests/:id/approve",
            post(routes::bridge::approve),
        )
        .route_layer(axum_middleware::from_fn_with_state(
            state.clone(),
            auth::middleware,
        ));

    // Routes an approved bridge may call, on its own token scheme.
    let bridge = Router::new()
        .route("/api/v1/bridge/session", get(routes::bridge::session))
        .route("/api/v1/bridge/notes", get(routes::bridge::notes))
        .route("/api/v1/bridge/notes/heads", post(routes::bridge::heads))
        .route("/api/v1/bridge/notes/:id", get(routes::bridge::note))
        .route("/api/v1/bridge/rules", get(routes::bridge::rules))
        .route(
            "/api/v1/bridge/proposals",
            post(routes::bridge::propose).layer(DefaultBodyLimit::max(BATCH_BODY_LIMIT)),
        )
        .route_layer(axum_middleware::from_fn_with_state(
            state.clone(),
            routes::bridge::middleware,
        ));

    let public = Router::new()
        .route("/api/v1/auth/signup", post(routes::auth::signup))
        .route("/api/v1/auth/login-params", get(routes::auth::login_params))
        .route(
            "/api/v1/auth/login",
            post(routes::auth::login).layer(DefaultBodyLimit::max(LOGIN_BODY_LIMIT)),
        )
        .route("/api/v1/auth/sign-out", post(routes::auth::sign_out))
        .route("/api/v1/health", get(routes::health::get))
        .route(
            "/api/v1/billing/dodo-webhook",
            post(routes::billing::dodo_webhook),
        )
        .route(
            "/api/v1/bridge/requests",
            post(routes::bridge::create_request),
        )
        .route(
            "/api/v1/bridge/requests/:id/poll",
            post(routes::bridge::poll_request),
        );

    Router::new()
        .merge(public)
        .merge(authed)
        .merge(bridge)
        .with_state(state)
}
