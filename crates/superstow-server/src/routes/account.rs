use axum::{
    extract::State,
    http::{HeaderMap, StatusCode},
    Extension, Json,
};
use superstow_engine::{ChangePassphraseInput, KeyWrapInput};

use crate::auth::AuthContext;
use crate::client_ip::ClientIp;
use crate::error::{ApiError, ApiResult};
use crate::state::AppState;
use crate::wire::{Account, ChangePassphraseResponse, KeyWrap};

pub async fn get(
    State(state): State<AppState>,
    Extension(auth): Extension<AuthContext>,
) -> ApiResult<Json<Account>> {
    let row = state
        .engine
        .get_account(&auth.account_id)
        .await?
        .ok_or_else(|| ApiError::not_found("account not found"))?;

    let shared_key_version = state.engine.shared_key_version(&auth.account_id).await?;
    Ok(Json(Account {
        shared_key_version: Some(shared_key_version),
        account_id: row.account_id,
        status: row.status,
        paid_through_at: row.paid_through_at,
        last_login_at: row.last_login_at,
        created_at: row.created_at,
    }))
}

/// `GET /api/v1/account/key-wraps`: every way into the account. The browser
/// fetches these at sign-in and unwraps the content key itself.
pub async fn key_wraps(
    State(state): State<AppState>,
    Extension(auth): Extension<AuthContext>,
) -> ApiResult<Json<Vec<KeyWrap>>> {
    let rows = state.engine.list_key_wraps(&auth.account_id).await?;
    let wraps = rows
        .into_iter()
        .map(|row| {
            Ok(KeyWrap {
                method: row.method,
                wrapped_key: row.wrapped_key,
                kdf_params: serde_json::from_str(&row.kdf_params)?,
            })
        })
        .collect::<Result<Vec<_>, serde_json::Error>>()?;
    Ok(Json(wraps))
}

/// `PUT /api/v1/account/key-wraps/passphrase`: create the first door. Only
/// on an account with none (409 otherwise); replacing a door needs the
/// current passphrase, through change-passphrase.
pub async fn create_passphrase_wrap(
    State(state): State<AppState>,
    Extension(auth): Extension<AuthContext>,
    Json(input): Json<KeyWrapInput>,
) -> ApiResult<StatusCode> {
    state
        .engine
        .create_first_passphrase_wrap(&auth.account_id, input)
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

/// `POST /api/v1/account/passphrase`: change the passphrase. Proves the
/// current one, replaces the login hash and the passphrase door together, and
/// signs out every other session. Rate-limited per IP like login, and a wrong
/// current passphrase counts against the account's login failure budget.
pub async fn change_passphrase(
    State(state): State<AppState>,
    client_ip: ClientIp,
    Extension(auth): Extension<AuthContext>,
    headers: HeaderMap,
    Json(input): Json<ChangePassphraseInput>,
) -> ApiResult<Json<ChangePassphraseResponse>> {
    if !state.login_limiter.check(client_ip.guesses()) {
        return Err(ApiError::rate_limited("too many attempts"));
    }
    let device = crate::auth::device_from_headers(&headers);
    let revoked_sessions = state
        .engine
        .change_passphrase(&auth.account_id, &auth.session_id, device.as_deref(), input)
        .await?;
    Ok(Json(ChangePassphraseResponse { revoked_sessions }))
}

/// Refuse a note write from an account with no key wrap. A note sealed under a
/// key nothing can recover is lost when the tab closes; this is what turns an
/// unfinished signup into a clear error instead of silent loss.
pub(crate) async fn require_key_wrap(state: &AppState, account_id: &str) -> ApiResult<()> {
    if state.engine.account_has_key_wrap(account_id).await? {
        Ok(())
    } else {
        Err(ApiError::no_key_wrap())
    }
}
