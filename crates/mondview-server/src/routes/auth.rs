//! Auth endpoints: signup, login-params, login.

use std::net::SocketAddr;

use axum::{
    extract::{ConnectInfo, Query, State},
    http::HeaderMap,
    response::{IntoResponse, Response},
    Json,
};
use mondview_core::{new_account_id, new_session_id, verify_passphrase_hash};
use mondview_db::{
    accounts::{self, AccountRow},
    auth_failures,
    sessions::{self, SessionRow},
    AccountStatus,
};
use time::{format_description::well_known::Rfc3339, OffsetDateTime};

use crate::error::{ApiError, ApiResult};
use crate::state::AppState;
use crate::wire::{
    Account, AuthLoginParamsQuery, AuthLoginParamsResponse, AuthLoginRequest, AuthLoginResponse,
    AuthSignupRequest, AuthSignupResponse, KdfParams, Session,
};

/// Length of a hex-encoded Argon2id output (32 bytes → 64 hex chars).
const PASSPHRASE_HASH_LENGTH: usize = 64;

/// Fixed-length placeholder used for constant-time compare against
/// missing accounts. Any 64-char string of distinct content works — the
/// caller's hash will never equal this by accident.
const DUMMY_HASH: &str = "0000000000000000000000000000000000000000000000000000000000000000";

/// Build the Set-Cookie value for the session cookie.
/// `HttpOnly` prevents JS access; `SameSite=Strict` prevents CSRF.
/// `Secure` is included: modern browsers honour it on localhost, and
/// production always runs behind an HTTPS reverse proxy.
fn session_cookie(session_id: &str) -> String {
    format!("mondview_session={session_id}; HttpOnly; SameSite=Strict; Path=/; Secure")
}

/// Default session lifetime. Overrideable via `SESSION_DURATION_DAYS` env var
/// for self-hosters with stricter security policies.
const SESSION_DURATION_DAYS_DEFAULT: i64 = 90;

/// Session lifetime when "stay signed in" is off — a short, transient session.
const SHORT_SESSION_DAYS: i64 = 1;

fn session_duration_days() -> i64 {
    std::env::var("SESSION_DURATION_DAYS")
        .ok()
        .and_then(|s| s.parse::<i64>().ok())
        .filter(|&n| n > 0)
        .unwrap_or(SESSION_DURATION_DAYS_DEFAULT)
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

fn parse_kdf_params(text: &str) -> ApiResult<KdfParams> {
    serde_json::from_str(text).map_err(|_| {
        ApiError::new(
            http::StatusCode::INTERNAL_SERVER_ERROR,
            crate::error::ApiErrorCode::ServerError,
            "corrupt kdf_params on stored account",
        )
    })
}

/// OWASP lower bound for Argon2id: `t ≥ 1`, `m ≥ 19 MiB` (`19456 KiB`),
/// `p ≥ 1`. We accept anything at or above; upper bounds prevent a
/// malicious or buggy client from setting parameters that would lock the
/// account forever.
const MIN_ARGON2_T: u32 = 1;
const MAX_ARGON2_T: u32 = 32;
const MIN_ARGON2_M_KIB: u32 = 19_456;
const MAX_ARGON2_M_KIB: u32 = 1_048_576; // 1 GiB
const MIN_ARGON2_P: u32 = 1;
const MAX_ARGON2_P: u32 = 16;
/// 16 raw bytes of salt → 24 base64 chars with padding (the canonical form
/// the TypeScript client emits via `btoa`) OR 22 chars unpadded. We accept
/// both for forward compat but reject anything else — the wire contract
/// says 16 raw bytes.
const MIN_SALT_B64_LEN: usize = 22;
const MAX_SALT_B64_LEN: usize = 24;

fn validate_signup(req: &AuthSignupRequest) -> ApiResult<()> {
    if req.passphrase_hash.len() != PASSPHRASE_HASH_LENGTH
        || !req.passphrase_hash.chars().all(|c| c.is_ascii_hexdigit())
    {
        return Err(ApiError::passphrase_too_weak(
            "passphrase_hash must be 64 hex characters",
        ));
    }
    let kdf = &req.kdf_params;
    if kdf.algorithm != "argon2id" {
        return Err(ApiError::invalid_input(
            "kdf_params.algorithm must be 'argon2id'",
        ));
    }
    if kdf.v != 19 {
        return Err(ApiError::invalid_input("kdf_params.v must be 19"));
    }
    if !(MIN_ARGON2_T..=MAX_ARGON2_T).contains(&kdf.t) {
        return Err(ApiError::invalid_input("kdf_params.t out of range"));
    }
    if !(MIN_ARGON2_M_KIB..=MAX_ARGON2_M_KIB).contains(&kdf.m) {
        return Err(ApiError::invalid_input("kdf_params.m out of range"));
    }
    if !(MIN_ARGON2_P..=MAX_ARGON2_P).contains(&kdf.p) {
        return Err(ApiError::invalid_input("kdf_params.p out of range"));
    }
    if !(MIN_SALT_B64_LEN..=MAX_SALT_B64_LEN).contains(&kdf.salt.len())
        || !kdf
            .salt
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '+' || c == '/' || c == '=')
    {
        return Err(ApiError::invalid_input(
            "kdf_params.salt must be base64-encoded",
        ));
    }
    Ok(())
}

pub async fn signup(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<AuthSignupRequest>,
) -> ApiResult<Response> {
    validate_signup(&req)?;

    let account_id = new_account_id();
    let session_id = new_session_id();
    let now_dt = time::OffsetDateTime::now_utc();
    let now = now_dt
        .format(&Rfc3339)
        .expect("Rfc3339 formatting is infallible for OffsetDateTime");

    let kdf_json = serde_json::to_string(&req.kdf_params)?;
    let account_row = AccountRow {
        account_id: account_id.clone(),
        passphrase_hash: req.passphrase_hash,
        kdf_params: kdf_json,
        status: AccountStatus::Active,
        paid_through_at: None,
        last_login_at: Some(now.clone()),
        polar_customer_id: None,
        created_at: now.clone(),
    };
    accounts::insert(&state.db, &account_row).await?;

    let expires_at = Some(
        (now_dt + time::Duration::days(session_duration_days()))
            .format(&Rfc3339)
            .expect("Rfc3339 formatting is infallible for OffsetDateTime"),
    );
    let session_row = SessionRow {
        session_id: session_id.clone(),
        account_id: account_id.clone(),
        created_at: now.clone(),
        last_seen_at: now,
        user_agent: user_agent(&headers),
        expires_at,
    };
    sessions::insert(&state.db, &session_row).await?;

    Ok((
        [(http::header::SET_COOKIE, session_cookie(&session_id))],
        Json(AuthSignupResponse {
            account: account_from_row(&account_row),
            session: session_from_row(&session_row, true),
            bearer_token: session_id,
        }),
    )
        .into_response())
}

pub async fn login_params(
    State(state): State<AppState>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    Query(query): Query<AuthLoginParamsQuery>,
) -> ApiResult<Json<AuthLoginParamsResponse>> {
    if !state.login_params_limiter.check(addr.ip()) {
        return Err(ApiError::rate_limited("too many login-params requests"));
    }

    let account = accounts::get_by_id(&state.db, &query.account_id).await?;
    // Vague-error: same response whether the account doesn't exist or is closed.
    let row = match account {
        Some(row) if row.status != AccountStatus::Closed => row,
        _ => return Err(ApiError::not_found("no such account")),
    };

    Ok(Json(AuthLoginParamsResponse {
        kdf_params: parse_kdf_params(&row.kdf_params)?,
    }))
}

pub async fn login(
    State(state): State<AppState>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(req): Json<AuthLoginRequest>,
) -> ApiResult<Response> {
    // Per-IP brute-force cap: regardless of which account_id the attacker
    // targets, they can't spam logins from a single source.
    if !state.login_limiter.check(addr.ip()) {
        return Err(ApiError::rate_limited("too many login attempts"));
    }

    // Validate the inbound hash shape BEFORE the DB lookup so the malformed
    // path takes the same code as the wrong-account path: uniform 401.
    if req.passphrase_hash.len() != PASSPHRASE_HASH_LENGTH
        || !req.passphrase_hash.chars().all(|c| c.is_ascii_hexdigit())
    {
        return Err(ApiError::not_authenticated(
            "Account number or passphrase didn't match.",
        ));
    }

    let now_dt = OffsetDateTime::now_utc();
    let now_string = now_dt
        .format(&Rfc3339)
        .expect("Rfc3339 formatting infallible");

    // Look up account. Compare passphrase hash in constant time regardless
    // of whether the account exists, so response timing doesn't leak it.
    let account = accounts::get_by_id(&state.db, &req.account_id).await?;
    let stored_hash = account
        .as_ref()
        .map(|row| row.passphrase_hash.as_str())
        .unwrap_or(DUMMY_HASH);

    let hash_ok = verify_passphrase_hash(&req.passphrase_hash, stored_hash);

    if !hash_ok || account.is_none() {
        // Always do the same DB work on the failure path so an attacker
        // can't tell "known account, wrong hash" from "unknown account"
        // by response timing. We bind the auth_failures row to the
        // *submitted* account_id (real or not) — counting against that
        // string is fine because a non-existent account has no legitimate
        // user to lock out.
        auth_failures::insert(&state.db, Some(&req.account_id), None, None, &now_string).await?;
        let window_start = (now_dt - state.login_failure_window)
            .format(&Rfc3339)
            .expect("Rfc3339 formatting infallible");
        let recent =
            auth_failures::count_recent_for_account(&state.db, &req.account_id, &window_start)
                .await?;
        // `>` (not `>=`): the Nth failure still returns 401; the (N+1)th
        // is the one that gets blocked. Matches "5 failures in 1h → 429".
        if recent > state.login_failure_threshold as i64 {
            return Err(ApiError::rate_limited("too many failed logins"));
        }
        return Err(ApiError::not_authenticated(
            "Account number or passphrase didn't match.",
        ));
    }

    let row = account.expect("checked above");
    if row.status == AccountStatus::Closed {
        return Err(ApiError::account_closed("account is closed"));
    }

    accounts::touch_last_login(&state.db, &row.account_id, &now_string).await?;
    let refreshed_account = AccountRow {
        last_login_at: Some(now_string.clone()),
        ..row.clone()
    };

    let session_id = new_session_id();
    // "Stay signed in" maps to session lifetime: the full duration when on, a
    // short one when off. The content key is unaffected either way.
    let session_days = if req.remember {
        session_duration_days()
    } else {
        SHORT_SESSION_DAYS
    };
    let expires_at = Some(
        (now_dt + time::Duration::days(session_days))
            .format(&Rfc3339)
            .expect("Rfc3339 formatting is infallible for OffsetDateTime"),
    );
    let session_row = SessionRow {
        session_id: session_id.clone(),
        account_id: row.account_id.clone(),
        created_at: now_string.clone(),
        last_seen_at: now_string,
        user_agent: user_agent(&headers),
        expires_at,
    };
    sessions::insert(&state.db, &session_row).await?;

    Ok((
        [(http::header::SET_COOKIE, session_cookie(&session_id))],
        Json(AuthLoginResponse {
            account: account_from_row(&refreshed_account),
            session: session_from_row(&session_row, true),
            bearer_token: session_id,
        }),
    )
        .into_response())
}
