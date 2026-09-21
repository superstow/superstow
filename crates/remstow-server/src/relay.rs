//! The narrow router a remote copy of the vault speaks.
//!
//! Health, the sync surface, and MCP. Not the notes REST API, not signup, not
//! a frontend bundle. Two identity edges, resolving through the control plane
//! and then that account's tenant engine:
//!
//! - **Sync** (`/api/v1/relay/*`): a pairing bearer. The desktop's machine
//!   credential; an OAuth token is refused here.
//! - **MCP** (`/mcp`, `/bearer/mcp`): an OAuth token at the former, a
//!   pairing bearer at the latter. Nothing is served without a credential —
//!   including `initialize` and `ping`. An unauthenticated probe must meet
//!   the 401 that starts discovery, not a success a client would read as
//!   "open server, no auth"; that reading is how a connector ends up
//!   phantom-connected with no tools and no popup. The loopback server
//!   keeps its open-initialize: locally the vault's key is the authority.
//!
//! Both edges resolve identity first — pairing id, via the control plane —
//! and only then look up the data-plane engine. A request never names its own
//! account: the account comes from what authenticated, and the handlers run
//! against that account's engine and no other. Unknown pairing, unknown
//! account, missing file, revoked or expired row: the same refusal.

use std::convert::Infallible;
use std::sync::Arc;

use axum::extract::{Extension, Request, State};
use axum::http::{header, HeaderMap, HeaderName, HeaderValue, Method, StatusCode};
use axum::middleware::{self, Next};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use futures_util::stream;
use serde_json::Value;
use tower_http::cors::{AllowOrigin, CorsLayer};

use crate::oauth::{now_rfc3339, RelayConfig};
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
    let sync = remstow_sync::router()
        .route_layer(middleware::from_fn_with_state(state.clone(), pairing_auth));
    // Revocation rides the same pairing auth but lives on the outer router:
    // it is the one sync action that must also reach the control plane, to
    // retire the index row that makes the pairing live.
    let revoke = Router::new()
        .route("/revoke", post(relay_revoke))
        .route_layer(middleware::from_fn_with_state(state.clone(), pairing_auth))
        .with_state(state.clone());

    Router::new()
        .route("/api/v1/health", get(health))
        .route("/mcp", post(relay_mcp).get(oauth_get))
        .route("/bearer/mcp", post(relay_mcp_bearer).get(bearer_get))
        .route("/api/v1/relay/provision", post(crate::provision::provision))
        .nest("/api/v1/relay", revoke)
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
        .with_state(state.clone())
        .nest("/api/v1/relay", sync)
        // Host gate before CORS so a bearer-host 404 still carries ACAO; CORS
        // last so browser preflight never hits a 405 from the method filter.
        .layer(middleware::from_fn_with_state(state, bearer_host_gate))
        .layer(cors_layer())
}

/// Browser MCP clients DCR and redeem tokens from a page origin. FastMCP
/// answers those with `Access-Control-Allow-Origin: *`; without it the
/// preflight 405s and the popup never starts.
fn cors_layer() -> CorsLayer {
    CorsLayer::new()
        .allow_origin(AllowOrigin::any())
        .allow_methods([Method::GET, Method::POST, Method::OPTIONS])
        .allow_headers([
            header::ACCEPT,
            header::AUTHORIZATION,
            header::CONTENT_TYPE,
            HeaderName::from_static("mcp-protocol-version"),
        ])
        .expose_headers([header::WWW_AUTHENTICATE])
        .max_age(std::time::Duration::from_secs(600))
}

/// On the pairing-bearer hostname, hide every trace of OAuth. Some
/// connectors probe root `/.well-known/oauth-authorization-server`; a 200
/// there makes them discard the configured bearer and never send
/// `Authorization` again. The OAuth host still needs that document, so the
/// split is the Host header — same authentication, hidden discovery.
async fn bearer_host_gate(State(relay): State<RelayState>, req: Request, next: Next) -> Response {
    let bearer_host = relay.config.bearer_host.trim();
    if bearer_host.is_empty() {
        return next.run(req).await;
    }
    let host = req
        .headers()
        .get(header::HOST)
        .and_then(|v| v.to_str().ok())
        .map(host_without_port)
        .unwrap_or_default();
    if !host.eq_ignore_ascii_case(bearer_host) {
        return next.run(req).await;
    }
    let path = req.uri().path();
    if path.starts_with("/.well-known/") || path.starts_with("/api/oauth/") {
        return (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({ "error": "not_found" })),
        )
            .into_response();
    }
    let mut res = next.run(req).await;
    if res.status() == StatusCode::UNAUTHORIZED {
        res.headers_mut()
            .insert(header::WWW_AUTHENTICATE, HeaderValue::from_static("Bearer"));
    }
    res
}

fn host_without_port(host: &str) -> &str {
    host.rsplit_once(':').map(|(name, _)| name).unwrap_or(host)
}

/// Liveness without credentials: the control plane must answer, since every
/// identity edge resolves through it. Tenant files are opened per request, so
/// their absence surfaces there rather than here.
async fn health(State(relay): State<RelayState>) -> Json<crate::wire::HealthResponse> {
    let db = if remstow_db::ping(relay.map.control()).await {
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

/// The pairing row behind a pairing id, verified against the control
/// plane's index: the two planes must agree on whose pairing this is, and a
/// revoked row authenticates nothing. Shared by sync and the pairing door.
async fn verified_pairing(
    relay: &RelayState,
    pairing_id: &str,
) -> Option<(Arc<TenantHandle>, String, remstow_db::pairings::PairingRow)> {
    let (handle, account) = tenant_for_pairing(relay, pairing_id).await?;
    let row = handle.engine.resolve_pairing(pairing_id).await.ok()??;
    if row.revoked_at.is_some() || row.account_id != account {
        return None;
    }
    Some((handle, account, row))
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
// `Result<_, Response>` is axum's idiom for a handler that can refuse. The lint
// assumes a large `Err` weighs down a hot path; an HTTP handler returns once,
// and `Box<Response>` does not implement `IntoResponse`, so there is no smaller
// type to hand back.
#[allow(clippy::result_large_err)]
async fn pairing_auth(
    State(relay): State<RelayState>,
    mut req: Request,
    next: Next,
) -> Result<Response, Response> {
    let token = bearer(req.headers()).ok_or_else(unauthorized)?;
    let refused = || unauthorized();

    let pairing_id = pairing_id_of(token).ok_or_else(refused)?;
    let (handle, _account, row) = verified_pairing(&relay, pairing_id)
        .await
        .ok_or_else(refused)?;
    let hash = row.bearer_token_hash.as_deref().ok_or_else(refused)?;
    if !remstow_core::verify_pairing_bearer(token, hash, pairing_id) {
        return Err(refused());
    }
    if row.expires_at.as_deref().is_some_and(rfc3339_expired) {
        return Err(refused());
    }

    req.extensions_mut()
        .insert(remstow_sync::AccountId(row.account_id.clone()));
    req.extensions_mut()
        .insert(remstow_sync::PairingId(row.pairing_id.clone()));
    req.extensions_mut().insert(handle.engine.clone());
    Ok(next.run(req).await)
}

/// The OAuth door. MCP clients that complete the spec flow authenticate with
/// a relay-issued token; the subject resolves through the allowlist to an
/// account, and the account's latest active pairing holds the shared key.
/// A missing or bad credential is an **HTTP 401** carrying the protected-
/// resource metadata URL — that is what starts (or restarts) a client's
/// flow — and pairing bearers are refused here by the same 401: this door
/// is OAuth only, and the bearer door exists for everything else.
async fn relay_mcp(
    State(relay): State<RelayState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let method = body
        .get("method")
        .and_then(|v| v.as_str())
        .unwrap_or("(none)")
        .to_string();
    if !relay.config.oauth_configured() {
        tracing::warn!(door = "oauth", method = %method, "503: oauth not configured");
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            "OAuth is not configured on this relay",
        )
            .into_response();
    }

    let Some(token) = bearer(&headers) else {
        tracing::info!(door = "oauth", method = %method, "401: no credential");
        return unauthorized_oauth(&relay, false);
    };
    match resolve_oauth_agent(&relay, token).await {
        AgentResolution::Authenticated(handle, auth) => {
            tracing::info!(door = "oauth", method = %method, pairing = %auth.pairing_id(), "serving");
            remstow_mcp::handle_with_auth(&handle.mcp, auth, body).await
        }
        // Authenticated but unservable is not an auth failure: the token and
        // allowlist are fine, so an HTTP 401 would send the client into a
        // re-auth loop that fixes nothing. The JSON-RPC error is what the
        // agent can read out and relay to its user.
        AgentResolution::NoPairing(message) => {
            tracing::info!(door = "oauth", method = %method, "no pairing");
            let id = body.get("id").cloned().unwrap_or(Value::Null);
            (
                StatusCode::OK,
                Json(remstow_mcp::jrpc_err(&id, -32000, message)),
            )
                .into_response()
        }
        AgentResolution::Unauthenticated => {
            tracing::info!(door = "oauth", method = %method, "401: invalid token");
            unauthorized_oauth(&relay, true)
        }
    }
}

/// The pairing door: a relay pairing bearer instead of OAuth, for clients
/// that cannot complete the flow (Mistral) and for scripts. The 401 carries
/// a **bare** `WWW-Authenticate: Bearer` — no resource metadata, no
/// discovery — so a client that auto-detects OAuth from the 401 falls back
/// to its configured token instead of dropping it and half-starting a dance
/// it cannot finish. OAuth tokens are refused here by the same 401.
async fn relay_mcp_bearer(
    State(relay): State<RelayState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let method = body
        .get("method")
        .and_then(|v| v.as_str())
        .unwrap_or("(none)")
        .to_string();
    match bearer(&headers) {
        None => {
            tracing::info!(door = "bearer", method = %method, "401: no credential");
            unauthorized_bare()
        }
        Some(token) => match resolve_pairing_agent(&relay, token).await {
            Some((handle, auth)) => {
                tracing::info!(door = "bearer", method = %method, pairing = %auth.pairing_id(), "serving");
                remstow_mcp::handle_with_auth(&handle.mcp, auth, body).await
            }
            None => {
                tracing::info!(
                    door = "bearer",
                    method = %method,
                    kind = token_kind(token),
                    "401: credential not resolved"
                );
                unauthorized_bare()
            }
        },
    }
}

/// RFC 6750 / RFC 9728: the 401 that starts (or, with `invalid_token`,
/// restarts) a client's OAuth flow.
fn unauthorized_oauth(relay: &RelayState, invalid: bool) -> Response {
    let meta = format!(
        "{}/.well-known/oauth-protected-resource/mcp",
        relay.config.issuer()
    );
    let value = if invalid {
        format!("Bearer error=\"invalid_token\", resource_metadata=\"{meta}\"")
    } else {
        format!("Bearer resource_metadata=\"{meta}\"")
    };
    (
        StatusCode::UNAUTHORIZED,
        [(http::header::WWW_AUTHENTICATE, value)],
    )
        .into_response()
}

/// The pairing door's 401: deliberately bare. No resource metadata means no
/// OAuth to discover, which is the whole point of this door.
fn unauthorized_bare() -> Response {
    (
        StatusCode::UNAUTHORIZED,
        [(http::header::WWW_AUTHENTICATE, "Bearer")],
    )
        .into_response()
}

/// Streamable HTTP GET. Unauthenticated probes still 401 so discovery
/// starts. A valid credential must **not** 401: that is how a client that
/// completed OAuth ends up "connected" with an empty tool list — it GETs
/// to open the SSE channel, we ignored the token, and it never POSTed
/// `tools/list`. We do not send events, but the stream has to stay open.
async fn oauth_get(State(relay): State<RelayState>, headers: HeaderMap) -> Response {
    match bearer(&headers) {
        None => {
            tracing::info!(door = "oauth", method = "GET", "401: no credential");
            unauthorized_oauth(&relay, false)
        }
        Some(token) => match resolve_oauth_agent(&relay, token).await {
            AgentResolution::Authenticated(_, auth) => {
                tracing::info!(door = "oauth", method = "GET", pairing = %auth.pairing_id(), "sse");
                mcp_sse()
            }
            AgentResolution::NoPairing(_) => {
                tracing::info!(door = "oauth", method = "GET", "sse (no pairing)");
                mcp_sse()
            }
            AgentResolution::Unauthenticated => {
                tracing::info!(door = "oauth", method = "GET", "401: invalid token");
                unauthorized_oauth(&relay, true)
            }
        },
    }
}

async fn bearer_get(State(relay): State<RelayState>, headers: HeaderMap) -> Response {
    match bearer(&headers) {
        None => {
            tracing::info!(door = "bearer", method = "GET", "401: no credential");
            unauthorized_bare()
        }
        Some(token) => match resolve_pairing_agent(&relay, token).await {
            Some((_, auth)) => {
                tracing::info!(door = "bearer", method = "GET", pairing = %auth.pairing_id(), "sse");
                mcp_sse()
            }
            None => {
                tracing::info!(
                    door = "bearer",
                    method = "GET",
                    kind = token_kind(token),
                    "401: credential not resolved"
                );
                unauthorized_bare()
            }
        },
    }
}

fn mcp_sse() -> Response {
    Sse::new(stream::pending::<Result<Event, Infallible>>())
        .keep_alive(KeepAlive::new().interval(std::time::Duration::from_secs(15)))
        .into_response()
}

/// Pairing tokens are `pair_….secret` (one dot). Relay JWTs have two.
/// Anything else is a pasted GitHub PAT or a mangled header.
fn token_kind(token: &str) -> &'static str {
    if token.starts_with("pair_") {
        "pairing"
    } else if token.matches('.').count() == 2 {
        "jwt"
    } else {
        "other"
    }
}

/// What the OAuth edge decided about one request.
enum AgentResolution {
    /// Serve: the account's key material is in hand.
    Authenticated(Arc<TenantHandle>, remstow_mcp::AuthContext),
    /// The token, subject, account, or tenant file failed somewhere — a
    /// genuine 401.
    Unauthenticated,
    /// The person is authenticated and their account is known, but no
    /// active relay pairing holds usable key material. Not a 401: the
    /// client would loop through re-auth fixing nothing.
    NoPairing(&'static str),
}

const NO_PAIRING_MESSAGE: &str =
    "this vault has no active relay pairing; enable the relay from the remstow desktop app";

/// The OAuth-to-pairing bridge: a verified token names a subject; the
/// allowlist names the account; the account's **latest active relay
/// pairing** holds the shared key. Latest wins so re-provisioning rotates
/// provenance to the current pairing; zero active pairings refuses, because
/// a mirror that cannot unwrap anything must not serve a husk.
async fn resolve_oauth_agent(relay: &RelayState, token: &str) -> AgentResolution {
    let Some(subject) = crate::oauth::verify_agent_token(&relay.config, token) else {
        return AgentResolution::Unauthenticated;
    };
    let Some(account) = relay.map.allowlist_account(&subject).await else {
        return AgentResolution::Unauthenticated;
    };
    let Some(handle) = relay.map.handle_for(&account).await else {
        return AgentResolution::Unauthenticated;
    };

    let Ok(rows) = handle.engine.list_pairings(&account).await else {
        return AgentResolution::Unauthenticated;
    };
    let mut candidates: Vec<_> = rows
        .into_iter()
        .filter(|row| {
            row.revoked_at.is_none()
                && row.wrapped_content_key.is_some()
                && row.pairing_key.is_some()
                && !row.expires_at.as_deref().is_some_and(rfc3339_expired)
        })
        .collect();
    candidates.sort_by(|a, b| {
        b.created_at
            .cmp(&a.created_at)
            .then_with(|| b.pairing_id.cmp(&a.pairing_id))
    });

    for row in candidates {
        // A corrupt wrap is skipped, not fatal: the next pairing serves.
        let Some(material) = unwrap_shared_key(&relay.config, &account, &row) else {
            tracing::warn!(
                pairing = %row.pairing_id,
                "oauth: pairing row exists but shared-key unwrap failed"
            );
            continue;
        };
        let limit = row
            .rate_limit_per_minute
            .filter(|n| *n > 0)
            .map(|n| n as usize)
            .unwrap_or(remstow_mcp::DEFAULT_RATE_LIMIT_PER_MINUTE);
        let _ = handle
            .engine
            .touch_pairing_used(&row.pairing_id, &now_rfc3339())
            .await;
        return AgentResolution::Authenticated(
            handle,
            remstow_mcp::AuthContext::new(account, row.pairing_id, material, limit),
        );
    }
    AgentResolution::NoPairing(NO_PAIRING_MESSAGE)
}

/// Unwrap a relay pairing's shared key — the only material the relay holds
/// that opens anything. The stored columns are sealed under the server's
/// at-rest key first (this is what makes a stolen backup or disk image
/// cost an attacker nothing usable); they are opened here, then the
/// pairing key opens the shared-key wrap under the shared-key tag.
fn unwrap_shared_key(
    config: &RelayConfig,
    account: &str,
    row: &remstow_db::pairings::PairingRow,
) -> Option<zeroize::Zeroizing<[u8; 32]>> {
    use base64::Engine as _;
    let sealed_pairing_key = row.pairing_key.as_deref()?;
    let sealed_wrap = row.wrapped_content_key.as_deref()?;
    let pairing_key_b64 = crate::at_rest::open_at_rest(
        &config.at_rest_key,
        account,
        &row.pairing_id,
        sealed_pairing_key,
    )?;
    let wrapped =
        crate::at_rest::open_at_rest(&config.at_rest_key, account, &row.pairing_id, sealed_wrap)?;
    let raw = base64::engine::general_purpose::STANDARD
        .decode(pairing_key_b64)
        .ok()?;
    let pairing_key = zeroize::Zeroizing::new(<[u8; 32]>::try_from(raw.as_slice()).ok()?);
    let opened = remstow_core::decrypt_envelope(
        &wrapped,
        &pairing_key,
        &remstow_core::ad_for_shared_key_wrap(account),
    )
    .ok()?;
    let key = <[u8; 32]>::try_from(opened.as_slice()).ok()?;
    Some(zeroize::Zeroizing::new(key))
}

/// The pairing door's resolution: verify the bearer against the tenant
/// file's row, then unwrap its shared key — the same material the OAuth
/// bridge ends up with, by a shorter road.
async fn resolve_pairing_agent(
    relay: &RelayState,
    token: &str,
) -> Option<(Arc<TenantHandle>, remstow_mcp::AuthContext)> {
    let pairing_id = pairing_id_of(token)?;
    let (handle, _account, row) = verified_pairing(relay, pairing_id).await?;
    let hash = row.bearer_token_hash.as_deref()?;
    if !remstow_core::verify_pairing_bearer(token, hash, pairing_id) {
        return None;
    }
    if row.expires_at.as_deref().is_some_and(rfc3339_expired) {
        return None;
    }
    let account = row.account_id.clone();
    let material = match unwrap_shared_key(&relay.config, &account, &row) {
        Some(material) => material,
        None => {
            tracing::warn!(
                pairing = %pairing_id,
                "bearer: token verified but shared-key unwrap failed"
            );
            return None;
        }
    };
    let limit = row
        .rate_limit_per_minute
        .filter(|n| *n > 0)
        .map(|n| n as usize)
        .unwrap_or(remstow_mcp::DEFAULT_RATE_LIMIT_PER_MINUTE);
    let _ = handle
        .engine
        .touch_pairing_used(pairing_id, &now_rfc3339())
        .await;
    Some((
        handle,
        remstow_mcp::AuthContext::new(account, pairing_id.to_string(), material, limit),
    ))
}

/// The desktop telling the relay it is done with a pairing: revoke the
/// row (its key material is NULLed per the revocation invariant), retire
/// the control-plane index that makes it live, and delete the account's
/// copy — the pushed shared set and the proposals awaiting collection.
/// "Stop using the relay and have its copy deleted" ends here.
///
/// A crash between the steps degrades safely: the pairing dies first, so a
/// partially-purged tenant file holds nothing that can authenticate or be
/// read through a live door.
// `Result<_, Response>` is axum's idiom for a handler that can refuse. The lint
// assumes a large `Err` weighs down a hot path; an HTTP handler returns once,
// and `Box<Response>` does not implement `IntoResponse`, so there is no smaller
// type to hand back.
#[allow(clippy::result_large_err)]
async fn relay_revoke(
    State(relay): State<RelayState>,
    Extension(remstow_sync::AccountId(account_id)): Extension<remstow_sync::AccountId>,
    Extension(remstow_sync::PairingId(pairing_id)): Extension<remstow_sync::PairingId>,
    Extension(engine): Extension<remstow_engine::Engine>,
) -> Result<Json<serde_json::Value>, Response> {
    engine
        .revoke_pairing(&account_id, &pairing_id)
        .await
        .map_err(|_| crate::provision::internal_error_response())?;
    relay
        .map
        .remove_pairing_index(&pairing_id)
        .await
        .map_err(|_| crate::provision::internal_error_response())?;
    engine
        .purge_pushed_data(&account_id)
        .await
        .map_err(|_| crate::provision::internal_error_response())?;
    Ok(Json(serde_json::json!({ "revoked": true })))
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
