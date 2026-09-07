//! The narrow router a remote copy of the vault speaks.
//!
//! Health, the sync surface, and MCP. Not the notes REST API, not signup, not
//! a frontend bundle. Two identity edges, resolving through the control plane
//! and then that account's tenant engine:
//!
//! - **Sync** (`/api/v1/relay/*`): a pairing bearer. The desktop's machine
//!   credential; an OAuth token is refused here.
//! - **MCP** (`/mcp`): the same pairing resolution for now; agents moving to
//!   GitHub OAuth is a later layer in front of this route, and when it lands
//!   the pairing path here goes away. `initialize` and `ping` are answered
//!   without a credential, as MCP clients expect.
//!
//! Both edges resolve identity first — pairing id, via the control plane —
//! and only then look up the data-plane engine. A request never names its own
//! account: the account comes from what authenticated, and the handlers run
//! against that account's engine and no other. Unknown pairing, unknown
//! account, missing file, revoked or expired row: the same refusal.

use std::sync::Arc;

use axum::extract::{Request, State};
use axum::http::{HeaderMap, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde_json::Value;

use crate::oauth::RelayConfig;
use crate::provision::PROVISION_ATTEMPTS_PER_MINUTE;
use crate::rate_limit::IpRateLimiter;
use crate::tenants::{TenantHandle, TenantMap};

/// Everything the relay's routes need. Cloned per request.
#[derive(Clone)]
pub struct RelayState {
    pub map: Arc<TenantMap>,
    /// Deployment configuration for the OAuth edge.
    pub config: RelayConfig,
    /// Bounds provisioning attempts per source IP. The provision credential
    /// is high-entropy, so this is brute-force damping, not the boundary.
    pub provision_limiter: Arc<IpRateLimiter>,
    /// Bounds OAuth endpoint attempts (register, authorize, token) per IP.
    pub oauth_limiter: Arc<IpRateLimiter>,
}

impl RelayState {
    /// The production shape. Tests build the struct directly with a
    /// permissive limiter and a config of their choosing.
    pub fn new(map: Arc<TenantMap>, config: RelayConfig) -> Self {
        Self {
            map,
            config,
            provision_limiter: Arc::new(IpRateLimiter::new(
                PROVISION_ATTEMPTS_PER_MINUTE,
                std::time::Duration::from_secs(60),
            )),
            oauth_limiter: crate::oauth::oauth_limiter(),
        }
    }
}

/// API-only router for a remote copy: health + sync + MCP. No notes HTTP,
/// no login, no static assets.
pub fn build_relay_router(state: RelayState) -> Router {
    let sync = mondview_sync::router()
        .route_layer(middleware::from_fn_with_state(state.clone(), pairing_auth));

    Router::new()
        .route("/api/v1/health", get(health))
        .route("/mcp", post(relay_mcp))
        .route("/api/v1/relay/provision", post(crate::provision::provision))
        .route(
            "/.well-known/oauth-protected-resource/mcp",
            get(crate::oauth::protected_resource_metadata),
        )
        .route(
            "/.well-known/oauth-authorization-server",
            get(crate::oauth::authorization_server_metadata),
        )
        .route("/api/oauth/register", post(crate::oauth::register))
        .route("/api/oauth/authorize", get(crate::oauth::authorize))
        .route("/api/oauth/callback", get(crate::oauth::callback))
        .route("/api/oauth/token", post(crate::oauth::token))
        .with_state(state)
        .nest("/api/v1/relay", sync)
}

/// Liveness without credentials: the control plane must answer, since every
/// identity edge resolves through it. Tenant files are opened per request, so
/// their absence surfaces there rather than here.
async fn health(State(relay): State<RelayState>) -> Json<crate::wire::HealthResponse> {
    let db = if mondview_db::ping(relay.map.control()).await {
        "ok"
    } else {
        "error"
    };
    Json(crate::wire::HealthResponse {
        status: "ok",
        version: env!("CARGO_PKG_VERSION"),
        db,
    })
}

/// The tenant a pairing id belongs to: identity first, via the control
/// plane's index, then that account's tenant file. This is the only place an
/// account comes from; a request body can name whatever it likes. `None`
/// means unknown pairing, unknown account, or missing file — fail closed,
/// with no pool and no file created.
async fn tenant_for_pairing(
    relay: &RelayState,
    pairing_id: &str,
) -> Option<(Arc<TenantHandle>, String)> {
    let account = relay.map.pairing_account(pairing_id).await?;
    let handle = relay.map.handle_for(&account).await?;
    Some((handle, account))
}

/// The pairing half of a bearer: `id.secret`, split at the first dot.
fn pairing_id_of(token: &str) -> Option<&str> {
    let dot = token.find('.')?;
    let pairing_id = &token[..dot];
    (!pairing_id.is_empty()).then_some(pairing_id)
}

/// Sync identity edge. The bearer is the desktop's machine credential — an
/// OAuth token (anything that is not `id.secret`) is refused: agents do not
/// reach push/pull. The pairing row is verified in the tenant file the
/// control plane pointed at, and the two planes must agree on whose pairing
/// this is; disagreeing is a corrupted provisioning state, and the safe
/// reading is refusal. Every failure is the same refusal.
async fn pairing_auth(
    State(relay): State<RelayState>,
    mut req: Request,
    next: Next,
) -> Result<Response, Response> {
    let token = bearer(req.headers()).ok_or_else(unauthorized)?;
    let refused = || unauthorized();

    let pairing_id = pairing_id_of(token).ok_or_else(refused)?;
    let (handle, account) = tenant_for_pairing(&relay, pairing_id)
        .await
        .ok_or_else(refused)?;

    let row = handle
        .engine
        .resolve_pairing(pairing_id)
        .await
        .map_err(|_| refused())?
        .ok_or_else(refused)?;
    if row.revoked_at.is_some() || row.account_id != account {
        return Err(refused());
    }
    let hash = row.bearer_token_hash.as_deref().ok_or_else(refused)?;
    if !mondview_core::verify_pairing_bearer(token, hash, pairing_id) {
        return Err(refused());
    }
    if row.expires_at.as_deref().is_some_and(rfc3339_expired) {
        return Err(refused());
    }

    req.extensions_mut()
        .insert(mondview_sync::AccountId(row.account_id));
    req.extensions_mut().insert(handle.engine.clone());
    Ok(next.run(req).await)
}

/// MCP identity edge: resolve the tenant, then hand the request to the shared
/// dispatch against that tenant's MCP state — which verifies the pairing row
/// itself, unwraps the shared key under its own tag, and answers an expired
/// credential with the one message that fixes it. `initialize`/`ping` and
/// unknown methods are answered without a tenant, exactly as the loopback
/// router does.
async fn relay_mcp(
    State(relay): State<RelayState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Some(response) = mondview_mcp::unauthenticated_response(&body) {
        return (StatusCode::OK, Json(response)).into_response();
    }

    let id = body.get("id").cloned().unwrap_or(Value::Null);
    let pairing_id = bearer(&headers).and_then(pairing_id_of);
    let resolved = match pairing_id {
        Some(pairing_id) => tenant_for_pairing(&relay, pairing_id).await,
        None => None,
    };
    match resolved {
        Some((handle, _account)) => mondview_mcp::handle(&handle.mcp, &headers, body).await,
        None => (StatusCode::OK, Json(mondview_mcp::jrpc_auth_error(&id))).into_response(),
    }
}

pub(crate) fn bearer(headers: &HeaderMap) -> Option<&str> {
    headers
        .get(http::header::AUTHORIZATION)?
        .to_str()
        .ok()
        .and_then(|s| s.strip_prefix("Bearer "))
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

/// Whether an RFC3339 timestamp has passed. An unparseable value counts as
/// expired: the column is written only by this codebase, so a value that
/// cannot be read is a corrupted row rather than an old format.
pub(crate) fn rfc3339_expired(expires_at: &str) -> bool {
    match time::OffsetDateTime::parse(expires_at, &time::format_description::well_known::Rfc3339) {
        Ok(at) => at <= time::OffsetDateTime::now_utc(),
        Err(_) => true,
    }
}

fn unauthorized() -> Response {
    (StatusCode::UNAUTHORIZED, "unauthorized").into_response()
}
