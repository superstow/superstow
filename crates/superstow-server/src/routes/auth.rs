//! Auth endpoints: signup, login-params, login.
//!
//! Thin transport adapters over [`superstow_engine::Engine`]'s auth methods. The
//! handlers own only transport concerns: the per-IP rate limiters (they need the
//! socket address), `Set-Cookie` assembly, and mapping the returned rows to the
//! wire DTOs. The account-level rules — signup validation, the constant-time
//! passphrase compare, per-account brute-force counting, the vague-error policy,
//! and session-duration/minting — live in `engine::auth`.

use axum::{
    extract::{Query, State},
    http::HeaderMap,
    response::{AppendHeaders, IntoResponse, Response},
    Json,
};
use subtle::ConstantTimeEq;
use superstow_db::{accounts::AccountRow, sessions::SessionRow};
use superstow_engine::LoginInput;

use crate::client_ip::ClientIp;
use crate::error::{ApiError, ApiResult};
use crate::state::AppState;
use crate::wire::{
    Account, AuthLoginParamsQuery, AuthLoginParamsResponse, AuthLoginResponse, AuthSignupRequest,
    AuthSignupResponse, Session,
};

/// Build the Set-Cookie value for the session cookie.
/// `HttpOnly` prevents JS access; `SameSite=Strict` prevents CSRF.
/// `Secure` is included: modern browsers honour it on localhost, and
/// production always runs behind an HTTPS reverse proxy.
fn session_cookie(session_id: &str) -> String {
    format!("superstow_session={session_id}; HttpOnly; SameSite=Strict; Path=/; Secure")
}

/// Build the Set-Cookie value for a new device cookie. `__Host-` keeps a
/// sibling subdomain from setting it; it lasts as long as a browser keeps one.
fn device_cookie(device: &str) -> String {
    let max_age = superstow_engine::DEVICE_LIFETIME_DAYS * 24 * 60 * 60;
    format!(
        "{}={device}; HttpOnly; SameSite=Strict; Path=/; Secure; Max-Age={max_age}",
        crate::auth::DEVICE_COOKIE_NAME
    )
}

/// The cookies a right sign-in sets: the session, and a device cookie when the
/// request carried none the server could use. Remembering the device is best
/// effort: the session is already made, and without it the device only shares
/// the account's guess budget next time.
async fn signed_in(
    state: &AppState,
    headers: &HeaderMap,
    account_id: &str,
    bearer: &str,
) -> AppendHeaders<Vec<(http::HeaderName, String)>> {
    let mut cookies = vec![(http::header::SET_COOKIE, session_cookie(bearer))];
    let presented = crate::auth::device_from_headers(headers);
    match state
        .engine
        .remember_device(account_id, presented.as_deref())
        .await
    {
        Ok(Some(device)) => cookies.push((http::header::SET_COOKIE, device_cookie(&device))),
        Ok(None) => {}
        Err(err) => eprintln!("could not remember a device: {err}"),
    }
    AppendHeaders(cookies)
}

fn user_agent(headers: &HeaderMap) -> Option<String> {
    headers
        .get(http::header::USER_AGENT)
        .and_then(|v| v.to_str().ok())
        .map(String::from)
}

fn account_from_row(row: &AccountRow) -> Account {
    Account {
        account_id: row.account_id.clone(),
        status: row.status,
        paid_through_at: row.paid_through_at.clone(),
        last_login_at: row.last_login_at.clone(),
        created_at: row.created_at.clone(),
        shared_key_version: None,
    }
}

fn session_from_row(row: &SessionRow, is_current: bool) -> Session {
    Session {
        session_id: row.session_id.clone(),
        account_id: row.account_id.clone(),
        created_at: row.created_at.clone(),
        last_seen_at: row.last_seen_at.clone(),
        user_agent: row.user_agent.clone(),
        is_current,
        expires_at: row.expires_at.clone(),
    }
}

/// Whether `given` is the server's invite code. Constant-time over the bytes,
/// so the response time doesn't reveal how much of a guess was right.
fn invite_matches(expected: &str, given: Option<&str>) -> bool {
    let given = given.unwrap_or("").trim();
    expected.as_bytes().ct_eq(given.as_bytes()).into()
}

pub async fn signup(
    State(state): State<AppState>,
    ClientIp(client_ip): ClientIp,
    headers: HeaderMap,
    Json(request): Json<AuthSignupRequest>,
) -> ApiResult<Response> {
    // Per-IP cap: every signup creates an account, and with an invite code set
    // this is also what bounds guessing it.
    if !state.signup_limiter.check(client_ip) {
        return Err(ApiError::rate_limited("too many sign-ups"));
    }
    if let Some(expected) = state.signup_invite_code.as_deref() {
        if !invite_matches(expected, request.invite_code.as_deref()) {
            return Err(ApiError::invite_required());
        }
    }
    let input = request.input;
    let (account_row, session_row, bearer_token) =
        state.engine.signup(input, user_agent(&headers)).await?;
    Ok((
        signed_in(&state, &headers, &account_row.account_id, &bearer_token).await,
        Json(AuthSignupResponse {
            account: account_from_row(&account_row),
            session: session_from_row(&session_row, true),
            bearer_token,
        }),
    )
        .into_response())
}

pub async fn login_params(
    State(state): State<AppState>,
    ClientIp(client_ip): ClientIp,
    Query(query): Query<AuthLoginParamsQuery>,
) -> ApiResult<Json<AuthLoginParamsResponse>> {
    // Per-IP cap (transport): bounds account-number enumeration from one source.
    if !state.login_params_limiter.check(client_ip) {
        return Err(ApiError::rate_limited("too many login-params requests"));
    }

    let kdf_params = state.engine.login_params(&query.account_id).await?;
    Ok(Json(AuthLoginParamsResponse { kdf_params }))
}

pub async fn login(
    State(state): State<AppState>,
    client_ip: ClientIp,
    headers: HeaderMap,
    Json(input): Json<LoginInput>,
) -> ApiResult<Response> {
    // Per-IP brute-force cap (transport): regardless of which account_id the
    // attacker targets, they can't spam logins from a single source. Runs
    // before the engine so a flood never reaches the per-account counter.
    if !state.login_limiter.check(client_ip.guesses()) {
        return Err(ApiError::rate_limited("too many login attempts"));
    }

    // A signed-in device unlocking sends its session too, and a device that
    // signed in before its device cookie; the engine gives either its own
    // guess budget.
    let current = crate::auth::bearer_from_headers(&headers);
    let device = crate::auth::device_from_headers(&headers);
    let (account_row, session_row, bearer_token) = state
        .engine
        .login(
            input,
            user_agent(&headers),
            current.as_deref(),
            device.as_deref(),
        )
        .await?;
    Ok((
        signed_in(&state, &headers, &account_row.account_id, &bearer_token).await,
        Json(AuthLoginResponse {
            account: account_from_row(&account_row),
            session: session_from_row(&session_row, true),
            bearer_token,
        }),
    )
        .into_response())
}
