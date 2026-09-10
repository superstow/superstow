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

use base64::Engine as _;

use axum::extract::{ConnectInfo, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

use crate::rate_limit::IpRateLimiter;
use crate::relay::RelayState;

/// Deployment configuration for the OAuth edge. Read once at startup.
#[derive(Clone)]
pub struct RelayConfig {
    /// Public base URL of this relay, no trailing slash — the issuer, the
    /// resource identifier's origin, and where GitHub returns to.
    pub base_url: String,
    /// GitHub origin for the authorize redirect **and** the token
    /// exchange (`/login/oauth/access_token`). That endpoint lives on
    /// `github.com`, not `api.github.com` — posting the code to the API
    /// origin 404s and the callback looks like GitHub refused.
    pub github_base: String,
    /// GitHub API origin for `/user` after the token exchange. Overridable
    /// in tests.
    pub github_api_base: String,
    /// Hostname served only to clients that cannot complete OAuth (Mistral).
    /// Empty disables the gate. On this Host, OAuth discovery 404s and a
    /// 401 is a bare `Bearer`, so the configured pairing token is not
    /// discarded. Same authentication, hidden discovery — the shape the
    /// vault MCP already uses on `mistral.dparksy.com`.
    pub mistral_host: String,
    pub github_client_id: String,
    pub github_client_secret: String,
    /// HMAC key for relay-issued agent tokens.
    pub jwt_secret: Zeroizing<Vec<u8>>,
    /// Sealing key for pairing material at rest in tenant files. Derived
    /// from the deployment's sops secret; relay mode refuses to start
    /// without one rather than writing plaintext pairing material.
    pub at_rest_key: Zeroizing<[u8; 32]>,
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
        tracing::warn!(endpoint = "register", "rate limited");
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

    let client_id = remstow_core::new_oauth_client_id();
    let now = now_rfc3339();
    let row = remstow_db::control::OAuthClientRow {
        client_id: client_id.clone(),
        redirect_uris: serde_json::to_string(&req.redirect_uris).unwrap_or_else(|_| "[]".into()),
        client_name: req.client_name.clone().filter(|n| !n.trim().is_empty()),
        created_at: now.clone(),
        last_used_at: None,
    };
    if let Err(e) = remstow_db::control::insert_oauth_client(relay.map.control(), &row).await {
        tracing_or_log(&e);
        return oauth_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "server_error",
            "registration failed",
        );
    }

    tracing::info!(client = %client_id, redirect = ?req.redirect_uris.first(),
        "dcr: client registered");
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

pub(crate) fn tracing_or_log(e: &remstow_db::DbError) {
    eprintln!("oauth edge: database error: {e}");
}

pub(crate) fn oauth_error(status: StatusCode, code: &str, message: &str) -> Response {
    (
        status,
        Json(serde_json::json!({ "error": code, "error_description": message })),
    )
        .into_response()
}

// ── authorization code flow ──────────────────────────────────────────────────

use axum::extract::Query;
use axum::http::header;
use serde::Serialize;

#[derive(Debug, Deserialize)]
pub struct AuthorizeQuery {
    pub response_type: Option<String>,
    pub client_id: Option<String>,
    pub redirect_uri: Option<String>,
    pub state: Option<String>,
    pub code_challenge: Option<String>,
    pub code_challenge_method: Option<String>,
    pub resource: Option<String>,
}

/// The authorize endpoint. Client and redirect are validated **before** any
/// redirect happens — an unknown client or a mismatched redirect gets a
/// plain error page, never a redirect to an unvalidated URI. Everything
/// after that is answered by redirecting to the client with an `error`
/// parameter, because that is the only channel it can read.
pub async fn authorize(
    State(relay): State<RelayState>,
    ConnectInfo(addr): ConnectInfo<std::net::SocketAddr>,
    Query(q): Query<AuthorizeQuery>,
) -> Response {
    if !relay.oauth_limiter.check(addr.ip()) {
        tracing::warn!(endpoint = "authorize", "rate limited");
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

    let Some(client_id) = q.client_id.as_deref() else {
        return oauth_error(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "client_id is required",
        );
    };
    let Ok(client) = remstow_db::control::get_oauth_client(relay.map.control(), client_id).await
    else {
        return oauth_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "server_error",
            "lookup failed",
        );
    };
    let Some(client) = client else {
        tracing::warn!(client = %client_id, "authorize refused: unknown client");
        return oauth_error(StatusCode::BAD_REQUEST, "invalid_request", "unknown client");
    };
    let registered: Vec<String> = serde_json::from_str(&client.redirect_uris).unwrap_or_default();
    let Some(redirect_uri) = q.redirect_uri.as_deref() else {
        tracing::warn!(client = %client_id, "authorize refused: no redirect_uri");
        return oauth_error(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "redirect_uri is required",
        );
    };
    if !registered.iter().any(|r| r == redirect_uri) {
        tracing::warn!(client = %client_id, redirect = %redirect_uri,
            registered = ?registered, "authorize refused: redirect_uri mismatch");
        return oauth_error(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "redirect_uri does not match the registration exactly",
        );
    }
    let redirect_with = |error: &str| {
        let mut location = url::Url::parse(redirect_uri).expect("registered redirect is a URL");
        {
            let mut pairs = location.query_pairs_mut();
            pairs.append_pair("error", error);
            if let Some(state) = q.state.as_deref() {
                pairs.append_pair("state", state);
            }
        }
        redirect(location.to_string())
    };

    if q.response_type.as_deref() != Some("code") {
        tracing::warn!(client = %client_id, redirect = %redirect_uri,
            response_type = ?q.response_type, "authorize refused: unsupported_response_type");
        return redirect_with("unsupported_response_type");
    }
    // PKCE S256 is mandatory: every registered client is public, so a code
    // intercepted on the redirect is worthless without the verifier.
    if q.code_challenge_method.as_deref() != Some("S256")
        || q.code_challenge.as_deref().is_none_or(|c| c.is_empty())
    {
        tracing::warn!(client = %client_id, redirect = %redirect_uri,
            method = ?q.code_challenge_method, "authorize refused: missing or plain pkce");
        return redirect_with("invalid_request");
    }
    // RFC 8707: an explicitly requested resource that is not this relay's
    // /mcp must not yield a token minted for something else.
    if q.resource
        .as_deref()
        .is_some_and(|r| r != relay.config.resource())
    {
        tracing::warn!(client = %client_id, resource = ?q.resource,
            expected = %relay.config.resource(), "authorize refused: invalid_target");
        return redirect_with("invalid_target");
    }

    let pending = remstow_db::control::OAuthPendingRow {
        state: remstow_core::new_oauth_state(),
        client_id: client_id.to_string(),
        redirect_uri: redirect_uri.to_string(),
        client_state: q.state.clone().unwrap_or_default(),
        code_challenge: q.code_challenge.clone().expect("checked above"),
        code_challenge_method: "S256".into(),
        created_at: now_rfc3339(),
    };
    if let Err(e) = remstow_db::control::insert_oauth_pending(relay.map.control(), &pending).await {
        tracing_or_log(&e);
        return redirect_with("server_error");
    }

    let location = format!(
        "{}/login/oauth/authorize?client_id={}&redirect_uri={}&state={}&scope=read:user",
        relay.config.github_base.trim_end_matches('/'),
        urlencoding(&relay.config.github_client_id),
        urlencoding(&format!("{}/api/oauth/callback", relay.config.issuer())),
        urlencoding(&pending.state),
    );
    tracing::info!(client = %client_id, redirect = %redirect_uri,
        resource = ?q.resource, "authorize accepted; redirecting to github");
    redirect(location)
}

fn urlencoding(value: &str) -> String {
    url::form_urlencoded::Serializer::new(String::new())
        .append_pair("v", value)
        .finish()
        .trim_start_matches("v=")
        .to_string()
}

fn redirect(location: String) -> Response {
    (StatusCode::FOUND, [(header::LOCATION, location)]).into_response()
}

#[derive(Debug, Deserialize)]
pub struct CallbackQuery {
    pub code: Option<String>,
    pub state: Option<String>,
    pub error: Option<String>,
}

#[derive(Debug, Deserialize)]
struct GitHubTokenResponse {
    access_token: Option<String>,
    /// GitHub answers `200` with an error body for a bad or spent code;
    /// surfacing it beats a bare "no token".
    error: Option<String>,
    error_description: Option<String>,
}

#[derive(Debug, Deserialize)]
struct GitHubUser {
    id: i64,
}

/// GitHub returns here. Consume the pending authorization, swap the code for
/// a GitHub token, resolve the subject, allowlist it, and send the client a
/// relay code. GitHub's own failures and refusals all land as an
/// `error=access_denied`-style redirect to the client — the client is the
/// only one that can show the user anything.
pub async fn callback(
    State(relay): State<RelayState>,
    ConnectInfo(addr): ConnectInfo<std::net::SocketAddr>,
    Query(q): Query<CallbackQuery>,
) -> Response {
    if !relay.oauth_limiter.check(addr.ip()) {
        tracing::warn!(endpoint = "callback", "rate limited");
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
    let Some(state) = q.state.as_deref() else {
        tracing::warn!("callback refused: no state");
        return oauth_error(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "state is required",
        );
    };
    let now = now_rfc3339();
    // Consumed on read: an unknown, expired, or replayed state is the same
    // refusal, and none of them may redirect anywhere.
    let Some(pending) = remstow_db::control::take_oauth_pending(relay.map.control(), state, &now)
        .await
        .ok()
        .flatten()
    else {
        tracing::warn!(client = ?q.state.as_deref().map(|s| s.len()), "callback refused: unknown, expired, or used state");
        return oauth_error(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "unknown, expired, or already-used authorization",
        );
    };
    tracing::info!(client = %pending.client_id, redirect = %pending.redirect_uri,
        "callback: state accepted; github code present = {}", q.code.is_some());
    let redirect_with = |error: &str| {
        let mut location = url::Url::parse(&pending.redirect_uri).expect("registered redirect");
        {
            let mut pairs = location.query_pairs_mut();
            pairs.append_pair("error", error);
            if !pending.client_state.is_empty() {
                pairs.append_pair("state", &pending.client_state);
            }
        }
        redirect(location.to_string())
    };

    let Some(github_code) = q.code.as_deref() else {
        return redirect_with(q.error.as_deref().unwrap_or("access_denied"));
    };

    let http = match reqwest::Client::builder()
        .user_agent(concat!("remstow-relay/", env!("CARGO_PKG_VERSION")))
        .build()
    {
        Ok(http) => http,
        Err(e) => {
            tracing::warn!(error = %e, "callback: http client failed to build");
            return redirect_with("server_error");
        }
    };
    // Token exchange is on github.com, not api.github.com. The API origin
    // 404s `/login/oauth/access_token` with a JSON `{message: Not Found}`
    // that has no `error` field, which used to be logged as a silent
    // refusal and sent the client `access_denied`.
    let token_url = format!(
        "{}/login/oauth/access_token",
        relay.config.github_base.trim_end_matches('/')
    );
    let github_redirect = format!("{}/api/oauth/callback", relay.config.issuer());
    let token: GitHubTokenResponse = match http
        .post(&token_url)
        .header(header::ACCEPT, "application/json")
        .form(&[
            ("client_id", relay.config.github_client_id.as_str()),
            ("client_secret", relay.config.github_client_secret.as_str()),
            ("code", github_code),
            ("redirect_uri", github_redirect.as_str()),
        ])
        .send()
        .await
    {
        Ok(res) => {
            let status = res.status();
            if !status.is_success() {
                tracing::warn!(status = %status, url = %token_url,
                    "callback: github token exchange returned a non-success status");
                return redirect_with("server_error");
            }
            match res.json().await {
                Ok(token) => token,
                Err(e) => {
                    tracing::warn!(status = %status, error = %e,
                        "callback: github token exchange returned an unreadable body");
                    return redirect_with("server_error");
                }
            }
        }
        Err(e) => {
            tracing::warn!(error = %e, url = %token_url, "callback: github token exchange request failed");
            return redirect_with("server_error");
        }
    };
    let Some(github_token) = token.access_token else {
        tracing::warn!(github_error = ?token.error, description = ?token.error_description,
            "callback: github refused the token exchange");
        return redirect_with("access_denied");
    };

    let user: GitHubUser = match http
        .get(format!(
            "{}/user",
            relay.config.github_api_base.trim_end_matches('/')
        ))
        .header(header::ACCEPT, "application/json")
        .header(header::AUTHORIZATION, format!("Bearer {github_token}"))
        .send()
        .await
    {
        Ok(res) if res.status().is_success() => match res.json().await {
            Ok(user) => user,
            Err(e) => {
                tracing::warn!(error = %e, "callback: github user response unreadable");
                return redirect_with("server_error");
            }
        },
        Ok(res) => {
            tracing::warn!(status = %res.status(), "callback: github user fetch failed");
            return redirect_with("server_error");
        }
        Err(e) => {
            tracing::warn!(error = %e, "callback: github user fetch request failed");
            return redirect_with("server_error");
        }
    };
    // The immutable numeric id — never the login, never an email.
    let subject = user.id.to_string();

    match remstow_db::control::allowlist_account(relay.map.control(), &subject).await {
        Ok(Some(account_id)) => {
            let code = remstow_core::new_oauth_code();
            let expires_at = time::OffsetDateTime::now_utc()
                .checked_add(time::Duration::minutes(10))
                .unwrap_or_else(time::OffsetDateTime::now_utc)
                .format(&time::format_description::well_known::Rfc3339)
                .unwrap_or_default();
            let row = remstow_db::control::OAuthCodeRow {
                code_hash: sha256_hex(&code),
                client_id: pending.client_id.clone(),
                redirect_uri: pending.redirect_uri.clone(),
                subject: subject.clone(),
                account_id,
                code_challenge: pending.code_challenge.clone(),
                code_challenge_method: "S256".into(),
                created_at: now.clone(),
                expires_at,
                used_at: None,
            };
            if let Err(e) = remstow_db::control::insert_oauth_code(relay.map.control(), &row).await
            {
                tracing_or_log(&e);
                return redirect_with("server_error");
            }
            let _ = remstow_db::control::touch_oauth_client(
                relay.map.control(),
                &pending.client_id,
                &now,
            )
            .await;
            tracing::info!(client = %pending.client_id, subject = %subject, "callback: relay code minted; redirecting to client");
            let mut location = url::Url::parse(&pending.redirect_uri).expect("registered redirect");
            {
                let mut pairs = location.query_pairs_mut();
                pairs.append_pair("code", &code);
                if !pending.client_state.is_empty() {
                    pairs.append_pair("state", &pending.client_state);
                }
            }
            redirect(location.to_string())
        }
        Ok(None) => {
            eprintln!("oauth: GitHub subject {subject} is not allowlisted; refusing");
            tracing::warn!(subject = %subject, client = %pending.client_id, "callback refused: subject not allowlisted");
            redirect_with("access_denied")
        }
        Err(e) => {
            tracing_or_log(&e);
            redirect_with("server_error")
        }
    }
}

#[derive(Debug, Deserialize)]
pub struct TokenRequest {
    pub grant_type: Option<String>,
    pub code: Option<String>,
    pub code_verifier: Option<String>,
    pub redirect_uri: Option<String>,
    pub client_id: Option<String>,
}

#[derive(Serialize)]
struct AgentTokenClaims {
    sub: String,
    iss: String,
    aud: String,
    iat: i64,
    exp: i64,
    jti: String,
}

/// Verify a relay-issued agent token, returning its subject. Signature,
/// expiry, issuer and audience are all checked; the caller resolves the
/// subject through the allowlist per request.
pub fn verify_agent_token(config: &RelayConfig, token: &str) -> Option<String> {
    #[derive(Deserialize)]
    struct Claims {
        sub: String,
    }
    let mut validation = jsonwebtoken::Validation::new(jsonwebtoken::Algorithm::HS256);
    validation.set_audience(&[config.resource()]);
    validation.set_issuer(&[config.issuer()]);
    validation.leeway = 30;
    let key = jsonwebtoken::DecodingKey::from_secret(&config.jwt_secret);
    let data = jsonwebtoken::decode::<Claims>(token, &key, &validation).ok()?;
    Some(data.claims.sub)
}

/// The token endpoint: redeem the code once, prove possession of the PKCE
/// verifier, and mint a relay token for the code's subject.
pub async fn token(
    State(relay): State<RelayState>,
    ConnectInfo(addr): ConnectInfo<std::net::SocketAddr>,
    axum::Form(form): axum::Form<TokenRequest>,
) -> Response {
    if !relay.oauth_limiter.check(addr.ip()) {
        tracing::warn!(endpoint = "token", "rate limited");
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
    if form.grant_type.as_deref() != Some("authorization_code") {
        return oauth_error(
            StatusCode::BAD_REQUEST,
            "unsupported_grant_type",
            "only authorization_code is supported",
        );
    }
    let (Some(code), Some(verifier), Some(redirect_uri), Some(client_id)) = (
        form.code.as_deref(),
        form.code_verifier.as_deref(),
        form.redirect_uri.as_deref(),
        form.client_id.as_deref(),
    ) else {
        return oauth_error(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "missing parameters",
        );
    };

    let now = now_rfc3339();
    let redeemed =
        match remstow_db::control::redeem_oauth_code(relay.map.control(), &sha256_hex(code), &now)
            .await
        {
            Ok(row) => row,
            Err(e) => {
                tracing_or_log(&e);
                return oauth_error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "server_error",
                    "redeem failed",
                );
            }
        };
    let Some(row) = redeemed else {
        tracing::warn!(client = ?client_id, "token refused: unknown, expired, or already-used code");
        return oauth_error(
            StatusCode::BAD_REQUEST,
            "invalid_grant",
            "unknown, expired, or already-used code",
        );
    };
    if row.client_id != client_id || row.redirect_uri != redirect_uri {
        tracing::warn!(client = %client_id, expected = %row.client_id, "token refused: client or redirect mismatch");
        return oauth_error(
            StatusCode::BAD_REQUEST,
            "invalid_grant",
            "client or redirect mismatch",
        );
    }
    if row.code_challenge_method != "S256" || pkce_s256(verifier) != row.code_challenge {
        tracing::warn!(client = %client_id, "token refused: pkce verification failed");
        return oauth_error(
            StatusCode::BAD_REQUEST,
            "invalid_grant",
            "PKCE verification failed",
        );
    }

    let now_unix = now_unix();
    let claims = AgentTokenClaims {
        sub: row.subject.clone(),
        iss: relay.config.issuer(),
        aud: relay.config.resource(),
        iat: now_unix,
        exp: now_unix + relay.config.token_ttl_days * 86_400,
        jti: remstow_core::new_oauth_state(),
    };
    let token = match jsonwebtoken::encode(
        &jsonwebtoken::Header::new(jsonwebtoken::Algorithm::HS256),
        &claims,
        &jsonwebtoken::EncodingKey::from_secret(&relay.config.jwt_secret),
    ) {
        Ok(token) => token,
        Err(_) => {
            return oauth_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "server_error",
                "mint failed",
            )
        }
    };
    let _ = remstow_db::control::touch_oauth_client(relay.map.control(), client_id, &now).await;
    tracing::info!(client = %client_id, subject = %row.subject, "token issued");

    Json(serde_json::json!({
        "access_token": token,
        "token_type": "Bearer",
        "expires_in": relay.config.token_ttl_days * 86_400,
    }))
    .into_response()
}

fn sha256_hex(value: &str) -> String {
    use sha2::Digest;
    hex::encode(Sha256::digest(value.as_bytes()))
}

/// PKCE S256: BASE64URL(SHA256(verifier)), unpadded, per RFC 7636.
pub(crate) fn pkce_s256(verifier: &str) -> String {
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()))
}
