//! Bearer-token auth middleware.
//!
//! The bearer token resolves to a session through its hash (see
//! `superstow-db::sessions`); `AuthContext::session_id` is that hash. We
//! accept the token either via `Authorization: Bearer <token>` or the
//! `superstow_session` HttpOnly cookie. The resolved session is injected
//! as an Axum extension so handlers can pull it via [`AuthContext`].

use axum::{
    extract::{Request, State},
    middleware::Next,
    response::Response,
};

use crate::error::ApiError;
use crate::state::AppState;

const COOKIE_NAME: &str = "superstow_session";

/// Per-request auth context. Cloned cheaply. Handlers extract this via
/// `axum::Extension<AuthContext>`; the [`middleware`] below populates it.
#[derive(Debug, Clone)]
pub struct AuthContext {
    pub account_id: String,
    pub session_id: String,
}

/// Extract the bearer token from headers. Prefers `Authorization: Bearer`;
/// falls back to the `superstow_session` cookie if no header is present.
fn extract_bearer(req: &Request) -> Option<String> {
    bearer_from_headers(req.headers())
}

/// [`extract_bearer`] for a handler that sees the headers but runs outside
/// the auth middleware (login, which may come from a signed-in device).
pub(crate) fn bearer_from_headers(headers: &http::HeaderMap) -> Option<String> {
    authorization_bearer(headers).or_else(|| session_cookie_from(headers))
}

/// Every session token a request carries: the `Authorization` bearer and the
/// session cookie, which can name different sessions (each tab keeps its own,
/// and the cookie holds the newest). Sign-out ends both.
pub(crate) fn session_tokens(headers: &http::HeaderMap) -> Vec<String> {
    let mut tokens: Vec<String> = authorization_bearer(headers).into_iter().collect();
    if let Some(cookie) = session_cookie_from(headers) {
        if !tokens.contains(&cookie) {
            tokens.push(cookie);
        }
    }
    tokens
}

fn authorization_bearer(headers: &http::HeaderMap) -> Option<String> {
    let rest = headers
        .get(http::header::AUTHORIZATION)?
        .to_str()
        .ok()?
        .strip_prefix("Bearer ")?
        .trim();
    (!rest.is_empty()).then(|| rest.to_string())
}

fn session_cookie_from(headers: &http::HeaderMap) -> Option<String> {
    let cookie_header = headers.get(http::header::COOKIE)?.to_str().ok()?;
    cookie_value(cookie_header, COOKIE_NAME)
}

/// The device cookie a request carries: set after a right sign-in, it gives
/// that device's later guesses at the passphrase a budget of their own.
pub(crate) const DEVICE_COOKIE_NAME: &str = "__Host-superstow_device";

pub(crate) fn device_from_headers(headers: &http::HeaderMap) -> Option<String> {
    let cookie_header = headers.get(http::header::COOKIE)?.to_str().ok()?;
    cookie_value(cookie_header, DEVICE_COOKIE_NAME)
}

/// Parse a Cookie header (one or more `name=value` pairs separated by `;`)
/// and return the value for `name`. Returns `None` if missing or empty.
fn cookie_value(header: &str, name: &str) -> Option<String> {
    for pair in header.split(';') {
        let pair = pair.trim();
        if let Some(eq) = pair.find('=') {
            let (k, v) = pair.split_at(eq);
            if k == name {
                let v = &v[1..];
                if !v.is_empty() {
                    return Some(v.to_string());
                }
            }
        }
    }
    None
}

/// Axum middleware: resolve the bearer to a session and inject
/// [`AuthContext`] as a request extension. 401s if no token or session.
pub async fn middleware(
    State(state): State<AppState>,
    mut req: Request,
    next: Next,
) -> Result<Response, ApiError> {
    let token =
        extract_bearer(&req).ok_or_else(|| ApiError::not_authenticated("missing bearer token"))?;

    let session = state
        .engine
        .resolve_session(&token)
        .await?
        .ok_or_else(|| ApiError::not_authenticated("invalid session"))?;
    // Best effort: a missed write only leaves the Active time a little old,
    // which is no reason to refuse the request.
    if let Err(err) = state.engine.record_session_use(&session).await {
        eprintln!("could not record a session's use: {err}");
    }

    req.extensions_mut().insert(AuthContext {
        account_id: session.account_id,
        session_id: session.session_id,
    });
    Ok(next.run(req).await)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cookie_value_extracts() {
        assert_eq!(
            cookie_value("superstow_session=abc123", "superstow_session"),
            Some("abc123".into())
        );
        assert_eq!(
            cookie_value(
                "foo=1; superstow_session=abc123; bar=2",
                "superstow_session"
            ),
            Some("abc123".into())
        );
        assert_eq!(cookie_value("foo=1", "superstow_session"), None);
        assert_eq!(
            cookie_value("superstow_session=", "superstow_session"),
            None
        );
    }
}
