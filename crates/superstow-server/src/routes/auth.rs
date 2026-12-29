//! Auth endpoints: signup, login-params, login, sign-out.
//!
//! Thin transport adapters over [`superstow_engine::Engine`]'s auth methods. The
//! handlers own only transport concerns: the per-IP rate limiters (they need the
//! socket address), `Set-Cookie` assembly, and mapping the returned rows to the
//! wire DTOs. The account-level rules — signup validation, the constant-time
//! passphrase compare, per-account brute-force counting, the vague-error policy,
//! and session-duration/minting — live in `engine::auth`.

use axum::{
    extract::{Query, State},
    http::{HeaderMap, StatusCode},
    response::{AppendHeaders, IntoResponse, Response},
    Json,
};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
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

/// The Set-Cookie value that removes the session cookie.
fn cleared_session_cookie() -> String {
    format!("{}; Max-Age=0", session_cookie(""))
}

/// Build the Set-Cookie value for a device cookie, new or renewed. `__Host-`
/// keeps a sibling subdomain from setting it; it lasts as long as a browser
/// keeps one.
fn device_cookie(device: &str) -> String {
    let max_age = superstow_engine::DEVICE_LIFETIME_DAYS * 24 * 60 * 60;
    format!(
        "{}={device}; HttpOnly; SameSite=Strict; Path=/; Secure; Max-Age={max_age}",
        crate::auth::DEVICE_COOKIE_NAME
    )
}

/// The cookies a right sign-in sets: the session, and a device cookie when the
/// request carried none the server could use, or carried one last renewed a
/// day or more ago (so a browser in use is never forgotten). Remembering the
/// device is best effort: the session is already made, and without it the
/// device only shares the account's guess budget next time.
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

/// Whether `given` is the server's invite code. Compares hashes in constant
/// time, so the response time reveals neither how much of a guess was right
/// nor the code's length.
fn invite_matches(expected: &str, given: Option<&str>) -> bool {
    let given = given.unwrap_or("").trim();
    Sha256::digest(expected)
        .ct_eq(&Sha256::digest(given))
        .into()
}

pub async fn signup(
    State(state): State<AppState>,
    client_ip: ClientIp,
    headers: HeaderMap,
    Json(request): Json<AuthSignupRequest>,
) -> ApiResult<Response> {
    // Per-host cap, then per-network, on every attempt. The host's comes
    // first, so a host past it spends nothing of its neighbours' allowance,
    // and both come before the ceiling below, so one network can take only
    // its own share of it. They also slow guesses at an invite code from one
    // network, but not from many: against those the code has to be long
    // enough not to be guessed.
    state
        .signup_limiter
        .try_acquire(client_ip.0)
        .and_then(|()| {
            state
                .signup_network_limiter
                .try_acquire(client_ip.network())
        })
        .map_err(|wait| ApiError::rate_limited_for("too many sign-ups from this network", wait))?;
    if let Some(expected) = state.signup_invite_code.as_deref() {
        if !invite_matches(expected, request.invite_code.as_deref()) {
            return Err(ApiError::invite_required());
        }
    }
    // The ceiling across every network. Taken before the account is made, so
    // sign-ups in flight together cannot pass it, and given back if none was.
    state.signup_ceiling.try_acquire(()).map_err(|wait| {
        eprintln!("sign-up refused: the hourly ceiling is reached (SIGNUPS_PER_HOUR)");
        ApiError::rate_limited_for("too many sign-ups right now", wait)
    })?;
    let (account_row, session_row, bearer_token) = state
        .engine
        .signup(request.input, user_agent(&headers))
        .await
        .inspect_err(|_| state.signup_ceiling.refund(&()))?;
    Ok((
        signed_in(&state, &headers, &account_row.account_id, &bearer_token).await,
        Json(AuthSignupResponse {
            account: Account::from(account_row),
            session: Session::of(session_row, true),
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
    // A signed-in device unlocking sends its session too, and a device that
    // signed in before its device cookie; the engine gives either its own
    // guess budget.
    let current = crate::auth::bearer_from_headers(&headers);
    let device = crate::auth::device_from_headers(&headers);

    // Per-IP brute-force cap (transport): regardless of which account_id the
    // attacker targets, they can't spam logins from a single source. Runs
    // before the engine so a flood never reaches the per-account counter.
    // Past it, a device that signed in to this account before has a per-host
    // budget of its own, so a neighbour in the same /48 cannot keep the owner
    // out. That budget is checked before the device lookup, which it bounds.
    if !state.login_limiter.check(client_ip.network()) {
        let known_device = device.is_some()
            && state.host_guess_limiter.check(client_ip.0)
            && state
                .engine
                .is_known_device(&input.account_id, device.as_deref())
                .await?;
        if !known_device {
            return Err(ApiError::rate_limited("too many login attempts"));
        }
    }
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
            account: Account::from(account_row),
            session: Session::of(session_row, true),
            bearer_token,
        }),
    )
        .into_response())
}

/// `POST /api/v1/auth/sign-out`: end the session the request's bearer names
/// and the one its cookie carries, and clear the cookie. Outside the auth
/// middleware, since either may already have ended. Holding a token is what
/// proves the right to end its session, so a token that names none is skipped
/// and the answer is 204 either way: the person is signed out.
///
/// The cookie's session may be another tab's (each tab keeps its own, and the
/// cookie holds the newest). It ends anyway: the cookie is the browser's, and
/// leaving it live is what let anyone opening the app afterwards reach the
/// unlock screen. Such a tab finds its session gone on its next request and
/// asks for a full sign-in. A tab on a session of its own stays signed in
/// until it reloads, when there is no cookie left to carry it.
pub async fn sign_out(State(state): State<AppState>, headers: HeaderMap) -> ApiResult<Response> {
    for token in crate::auth::session_tokens(&headers) {
        if let Some(session) = state.engine.resolve_session(&token).await? {
            state
                .engine
                .delete_session(&session.account_id, &session.session_id)
                .await?;
        }
    }
    Ok((
        AppendHeaders([(http::header::SET_COOKIE, cleared_session_cookie())]),
        StatusCode::NO_CONTENT,
    )
        .into_response())
}
