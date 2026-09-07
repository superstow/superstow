//! The relay's OAuth edge: the relay acts as the authorization server for
//! MCP clients, with GitHub as the upstream identity provider.
//!
//! Two doors, deliberately strict:
//!
//! - **`/mcp` — OAuth only.** Clients that complete the MCP auth flow (the
//!   spec: RFC 9728 discovery, RFC 8414 metadata, dynamic registration,
//!   PKCE) get a relay-issued JWT whose subject is the immutable numeric
//!   GitHub id. The allowlist — never the token — resolves that subject to
//!   an account, per request, so removing a row kills a live token.
//! - **`/bearer/mcp` — pairing bearer only.** Same tool surface, credential
//!   chosen and revocable in the desktop's pairing list. Its 401 carries a
//!   bare `WWW-Authenticate: Bearer` with **no** `resource_metadata`, and it
//!   serves no discovery: clients that auto-detect OAuth from the 401 and
//!   then cannot finish the flow (Mistral) fall back to their configured
//!   token instead of dropping it.
//!
//! No root `/.well-known` alias — on the prior art it is what sent a
//! path-scoped client to the wrong conclusion and cost it its bearer.

use std::sync::Arc;

use axum::extract::{ConnectInfo, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::Deserialize;
use zeroize::Zeroizing;

use crate::rate_limit::IpRateLimiter;
use crate::relay::RelayState;

/// Deployment configuration for the OAuth edge. Read once at startup.
#[derive(Clone)]
pub struct RelayConfig {
    /// Public base URL of this relay, no trailing slash — the issuer, the
    /// resource identifier's origin, and where GitHub returns to.
    pub base_url: String,
    /// GitHub origin for the authorize redirect. Overridable in tests.
    pub github_base: String,
    /// GitHub API origin for the token exchange and `/user`. Overridable in
    /// tests.
    pub github_api_base: String,
    pub github_client_id: String,
    pub github_client_secret: String,
    /// HMAC key for relay-issued agent tokens.
    pub jwt_secret: Zeroizing<Vec<u8>>,
    /// Agent token lifetime. Re-auth is near-silent with a GitHub session;
    /// the bound stays tight rather than minting month-long tokens.
    pub token_ttl_days: i64,
}

impl RelayConfig {
    pub fn resource(&self) -> String {
        format!("{}/mcp", self.base_url.trim_end_matches('/'))
    }

    pub fn issuer(&self) -> String {
        self.base_url.trim_end_matches('/').to_string()
    }

    /// Whether the OAuth door can function at all. A relay deployed for
    /// sync-only (or before its GitHub app exists) serves everything else
    /// and answers the OAuth endpoints with a clear refusal.
    pub fn oauth_configured(&self) -> bool {
        !self.github_client_id.is_empty()
            && !self.github_client_secret.is_empty()
            && self.jwt_secret.len() >= 32
    }
}

/// How many requests one source IP may make against the OAuth endpoints per
/// window. Registration and authorize are the abusable ones.
pub(crate) const OAUTH_ATTEMPTS_PER_MINUTE: u32 = 30;

pub(crate) fn oauth_limiter() -> Arc<IpRateLimiter> {
    Arc::new(IpRateLimiter::new(
        OAUTH_ATTEMPTS_PER_MINUTE,
        std::time::Duration::from_secs(60),
    ))
}

// ── discovery ────────────────────────────────────────────────────────────────

/// RFC 9728 protected-resource metadata for the `/mcp` resource, at the
/// `/mcp`-scoped path, as named in the 401's `WWW-Authenticate`.
pub async fn protected_resource_metadata(
    State(relay): State<RelayState>,
) -> Json<serde_json::Value> {
    let base = relay.config.issuer();
    Json(serde_json::json!({
        "resource": relay.config.resource(),
        "authorization_servers": [base],
        "scopes_supported": ["read:user"],
        "bearer_methods_supported": ["header"],
    }))
}

/// RFC 8414 authorization-server metadata. The relay is its own AS; GitHub
/// is only ever the upstream identity provider behind `/authorize`.
pub async fn authorization_server_metadata(
    State(relay): State<RelayState>,
) -> Json<serde_json::Value> {
    let base = relay.config.issuer();
    Json(serde_json::json!({
        "issuer": base,
        "authorization_endpoint": format!("{base}/api/oauth/authorize"),
        "token_endpoint": format!("{base}/api/oauth/token"),
        "registration_endpoint": format!("{base}/api/oauth/register"),
        "response_types_supported": ["code"],
        "grant_types_supported": ["authorization_code"],
        "code_challenge_methods_supported": ["S256"],
        "token_endpoint_auth_methods_supported": ["none"],
        "scopes_supported": ["read:user"],
    }))
}

// ── dynamic client registration ──────────────────────────────────────────────

#[derive(Debug, Deserialize)]
pub struct RegistrationRequest {
    #[serde(default)]
    pub redirect_uris: Vec<String>,
    #[serde(default)]
    pub client_name: Option<String>,
    #[serde(default)]
    pub token_endpoint_auth_method: Option<String>,
}

/// Open registration for **public** clients. Anything claiming a secret, a
/// non-code grant, or an unacceptable redirect is refused rather than
/// silently normalized — a client that cannot say what it is doing has no
/// business holding a registration.
pub async fn register(
    State(relay): State<RelayState>,
    ConnectInfo(addr): ConnectInfo<std::net::SocketAddr>,
    Json(req): Json<RegistrationRequest>,
) -> Response {
    if !relay.oauth_limiter.check(addr.ip()) {
        return oauth_error(
            StatusCode::TOO_MANY_REQUESTS,
            "slow_down",
            "too many requests",
        );
    }
    if !relay.config.oauth_configured() {
        return oauth_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "server_error",
            "OAuth is not configured on this relay",
        );
    }

    if req
        .token_endpoint_auth_method
        .as_deref()
        .is_some_and(|m| m != "none")
    {
        return oauth_error(
            StatusCode::BAD_REQUEST,
            "invalid_client_metadata",
            "only public clients (token_endpoint_auth_method: none) are supported",
        );
    }
    if req.redirect_uris.is_empty() {
        return oauth_error(
            StatusCode::BAD_REQUEST,
            "invalid_redirect_uri",
            "redirect_uris is required",
        );
    }
    for uri in &req.redirect_uris {
        if !acceptable_redirect(uri) {
            return oauth_error(
                StatusCode::BAD_REQUEST,
                "invalid_redirect_uri",
                "redirect_uris must be https, loopback http, or a private-use scheme",
            );
        }
    }

    let client_id = mondview_core::new_oauth_client_id();
    let now = now_rfc3339();
    let row = mondview_db::control::OAuthClientRow {
        client_id: client_id.clone(),
        redirect_uris: serde_json::to_string(&req.redirect_uris).unwrap_or_else(|_| "[]".into()),
        client_name: req.client_name.clone().filter(|n| !n.trim().is_empty()),
        created_at: now.clone(),
        last_used_at: None,
    };
    if let Err(e) = mondview_db::control::insert_oauth_client(relay.map.control(), &row).await {
        tracing_or_log(&e);
        return oauth_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "server_error",
            "registration failed",
        );
    }

    let issued_at = now_unix();
    Json(serde_json::json!({
        "client_id": client_id,
        "client_id_issued_at": issued_at,
        "redirect_uris": req.redirect_uris,
        "token_endpoint_auth_method": "none",
        "grant_types": ["authorization_code"],
        "response_types": ["code"],
        "client_name": req.client_name,
    }))
    .into_response()
}

/// Where a public client may send the user after authorization: https, an
/// RFC 8252 loopback http URL, or a private-use scheme (`claude://`). Exact
/// string matching at authorize/token time is what actually prevents an
/// open redirect; this only keeps obvious garbage out of the registration.
fn acceptable_redirect(uri: &str) -> bool {
    let Ok(parsed) = url::Url::parse(uri) else {
        return false;
    };
    match parsed.scheme() {
        "https" => true,
        "http" => matches!(
            parsed.host_str(),
            Some("127.0.0.1") | Some("localhost") | Some("[::1]")
        ),
        // Private-use schemes redirect into an app on the user's own device.
        _ => true,
    }
}

pub(crate) fn now_rfc3339() -> String {
    time::OffsetDateTime::now_utc()
        .format(&time::format_description::well_known::Rfc3339)
        .unwrap_or_default()
}

pub(crate) fn now_unix() -> i64 {
    time::OffsetDateTime::now_utc().unix_timestamp()
}

pub(crate) fn tracing_or_log(e: &mondview_db::DbError) {
    eprintln!("oauth edge: database error: {e}");
}

pub(crate) fn oauth_error(status: StatusCode, code: &str, message: &str) -> Response {
    (
        status,
        Json(serde_json::json!({ "error": code, "error_description": message })),
    )
        .into_response()
}
