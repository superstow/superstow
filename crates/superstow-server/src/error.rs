//! Server error type. Implements `IntoResponse` so handler functions
//! `return Err(ApiError::…)?` and the framework serializes the canonical
//! JSON envelope the frontend's typed client already parses.

use std::time::Duration;

use axum::{
    http::{self, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use serde::Serialize;
use thiserror::Error;

/// Wire-level error code. Must stay in sync with the TypeScript
/// `ApiErrorCode` discriminant — adding a code here means the client
/// also has to handle it.
#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ApiErrorCode {
    NotAuthenticated,
    NotFound,
    RateLimited,
    InvalidInput,
    Conflict,
    PassphraseTooWeak,
    AccountClosed,
    DecryptionFailed,
    /// A note write from an account with no key wrap: the content key that
    /// sealed it could not be recovered once the tab closed.
    NoKeyWrap,
    /// The plan's storage or bridge limit would be passed.
    QuotaExceeded,
    /// Signups on this server need an invite code, and none (or a wrong one)
    /// came with the request.
    InviteRequired,
    ServerError,
}

#[derive(Debug, Error)]
pub enum ApiError {
    #[error("{code:?}: {message}")]
    Api {
        status: StatusCode,
        code: ApiErrorCode,
        message: String,
        details: Option<serde_json::Value>,
    },

    #[error("db error: {0}")]
    Db(#[from] superstow_db::DbError),

    #[error("json error: {0}")]
    Json(#[from] serde_json::Error),
}

impl ApiError {
    pub fn new(status: StatusCode, code: ApiErrorCode, message: impl Into<String>) -> Self {
        ApiError::Api {
            status,
            code,
            message: message.into(),
            details: None,
        }
    }

    pub fn with_details(mut self, value: serde_json::Value) -> Self {
        if let ApiError::Api { details, .. } = &mut self {
            *details = Some(value);
        }
        self
    }

    /// Add one field to the details, keeping what is there.
    pub fn with_detail(mut self, key: &str, value: impl Into<serde_json::Value>) -> Self {
        if let ApiError::Api { details, .. } = &mut self {
            details.get_or_insert_with(|| serde_json::json!({}))[key] = value.into();
        }
        self
    }

    pub fn not_authenticated(message: impl Into<String>) -> Self {
        Self::new(
            StatusCode::UNAUTHORIZED,
            ApiErrorCode::NotAuthenticated,
            message,
        )
    }

    pub fn not_found(message: impl Into<String>) -> Self {
        Self::new(StatusCode::NOT_FOUND, ApiErrorCode::NotFound, message)
    }

    pub fn rate_limited(message: impl Into<String>) -> Self {
        Self::new(
            StatusCode::TOO_MANY_REQUESTS,
            ApiErrorCode::RateLimited,
            message,
        )
    }

    /// A refusal that says when to try again: `Retry-After` and the details'
    /// `retry_after_secs`, both in whole seconds.
    pub fn rate_limited_for(message: impl Into<String>, wait: Duration) -> Self {
        Self::rate_limited(message)
            .with_details(serde_json::json!({ "retry_after_secs": retry_after_secs(wait) }))
    }

    pub fn invalid_input(message: impl Into<String>) -> Self {
        Self::new(StatusCode::BAD_REQUEST, ApiErrorCode::InvalidInput, message)
    }

    pub fn passphrase_too_weak(message: impl Into<String>) -> Self {
        Self::new(
            StatusCode::BAD_REQUEST,
            ApiErrorCode::PassphraseTooWeak,
            message,
        )
    }

    pub fn account_closed(message: impl Into<String>) -> Self {
        Self::new(
            StatusCode::UNAUTHORIZED,
            ApiErrorCode::AccountClosed,
            message,
        )
    }

    pub fn conflict(message: impl Into<String>) -> Self {
        Self::new(StatusCode::CONFLICT, ApiErrorCode::Conflict, message)
    }

    pub fn invite_required() -> Self {
        Self::new(
            StatusCode::FORBIDDEN,
            ApiErrorCode::InviteRequired,
            "Sign-ups need an invite right now. Open the invite link you were given, or enter its code.",
        )
    }

    pub fn no_key_wrap() -> Self {
        Self::new(
            StatusCode::CONFLICT,
            ApiErrorCode::NoKeyWrap,
            "finish setting up this account's key before writing notes",
        )
    }
}

/// A wait as `Retry-After` gives it: whole seconds, rounded up, so a client
/// that waits that long finds its window open, and never 0, which would read
/// as "now".
fn retry_after_secs(wait: Duration) -> u64 {
    wait.as_millis().div_ceil(1000).max(1) as u64
}

/// Translate a domain error from `superstow-engine` into the server's wire
/// error. The engine is transport-agnostic and never knows about HTTP status
/// codes; this is the single place that maps its taxonomy onto `ApiError`.
/// Behaviour must match what the handlers produced inline before the engine
/// extraction — in particular a `Conflict` whose `details` is JSON `null`
/// surfaces with no `details` key (note create/patch), while a non-null
/// `details` is carried through verbatim (proposal accept's conflict details).
impl From<superstow_engine::EngineError> for ApiError {
    fn from(err: superstow_engine::EngineError) -> Self {
        use superstow_engine::EngineError;
        match err {
            EngineError::NotFound(m) => ApiError::not_found(m),
            EngineError::InvalidInput(m) => ApiError::invalid_input(m),
            EngineError::PassphraseTooWeak(m) => ApiError::passphrase_too_weak(m),
            EngineError::NotAuthenticated(m) => ApiError::not_authenticated(m),
            EngineError::RateLimited(m) => ApiError::rate_limited(m),
            EngineError::AccountClosed(m) => ApiError::account_closed(m),
            EngineError::QuotaExceeded(m) => {
                ApiError::new(StatusCode::PAYMENT_REQUIRED, ApiErrorCode::QuotaExceeded, m)
            }
            EngineError::NoKeyWrap => ApiError::no_key_wrap(),
            // Clients go by the details, not the message.
            EngineError::ProposalSettled => ApiError::invalid_input(err.to_string())
                .with_details(serde_json::json!({ "already_settled": true })),
            EngineError::Conflict { message, details } => {
                let e = ApiError::conflict(message);
                if details.is_null() {
                    e
                } else {
                    e.with_details(details)
                }
            }
            // Redacted to a generic 500 by `IntoResponse`, same as a direct
            // `ApiError::Db`/`ApiError::Json` — reuse those arms.
            EngineError::Db(e) => ApiError::Db(e),
            EngineError::Json(e) => ApiError::Json(e),
        }
    }
}

#[derive(Serialize)]
struct ApiErrorBody<'a> {
    code: ApiErrorCode,
    message: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    details: Option<&'a serde_json::Value>,
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let (status, code, message, details) = match &self {
            ApiError::Api {
                status,
                code,
                message,
                details,
            } => (*status, *code, message.clone(), details.clone()),
            // Unexpected internal failures must not leak detail.
            ApiError::Db(_) | ApiError::Json(_) => (
                StatusCode::INTERNAL_SERVER_ERROR,
                ApiErrorCode::ServerError,
                "internal server error".to_string(),
                None,
            ),
        };
        // TODO: use a real logger. Until then stderr is the only trace of a 5xx.
        if status.is_server_error() {
            eprintln!("server error: {self}");
        }
        let retry_after = details
            .as_ref()
            .filter(|_| matches!(code, ApiErrorCode::RateLimited))
            .and_then(|d| d["retry_after_secs"].as_u64());
        let body = ApiErrorBody {
            code,
            message: &message,
            details: details.as_ref(),
        };
        let mut res = (status, Json(body)).into_response();
        if let Some(secs) = retry_after {
            res.headers_mut()
                .insert(http::header::RETRY_AFTER, http::HeaderValue::from(secs));
        }
        res
    }
}

pub type ApiResult<T> = Result<T, ApiError>;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_wait_is_whole_seconds_rounded_up_and_at_least_one() {
        for (millis, secs) in [(0, 1), (1, 1), (999, 1), (1000, 1), (1001, 2), (59_400, 60)] {
            assert_eq!(
                retry_after_secs(std::time::Duration::from_millis(millis)),
                secs,
                "{millis} ms"
            );
        }
    }

    #[test]
    fn a_rate_limited_response_says_when_to_retry() {
        let res = ApiError::rate_limited_for("slow down", std::time::Duration::from_millis(16_200))
            .into_response();
        assert_eq!(res.status(), StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(res.headers()[axum::http::header::RETRY_AFTER], "17");
        // One without a wait has no header.
        let res = ApiError::rate_limited("slow down").into_response();
        assert!(res.headers().get(axum::http::header::RETRY_AFTER).is_none());
    }
}
