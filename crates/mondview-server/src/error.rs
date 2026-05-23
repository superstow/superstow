//! Server error type. Implements `IntoResponse` so handler functions
//! `return Err(ApiError::…)?` and the framework serializes the canonical
//! JSON envelope the frontend's typed client already parses.

use axum::{
    http::StatusCode,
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
    NotAuthorized,
    NotFound,
    RateLimited,
    InvalidInput,
    Conflict,
    PassphraseTooWeak,
    AccountLapsed,
    AccountClosed,
    DecryptionFailed,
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
    Db(#[from] mondview_db::DbError),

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
        // TODO: hook a real logger in 9.E so 5xx errors don't disappear silently.
        if status.is_server_error() {
            eprintln!("server error: {self}");
        }
        let body = ApiErrorBody {
            code,
            message: &message,
            details: details.as_ref(),
        };
        (status, Json(body)).into_response()
    }
}

pub type ApiResult<T> = Result<T, ApiError>;
