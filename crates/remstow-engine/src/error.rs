//! Engine error taxonomy.
//!
//! Domain-meaningful errors that transport adapters map to their own shapes:
//! the HTTP server maps these to `ApiError` + a `StatusCode`, the MCP server to
//! a JSON-RPC error. The engine never knows about HTTP status codes.

use remstow_db::DbError;

#[derive(Debug, thiserror::Error)]
pub enum EngineError {
    /// The requested entity does not exist (or is not owned by the account).
    #[error("{0}")]
    NotFound(String),
    /// The request is well-formed but violates a domain rule.
    #[error("{0}")]
    InvalidInput(String),
    /// An optimistic-concurrency or uniqueness conflict. `details` carries the
    /// domain payload (e.g. the current head op id) the caller surfaces.
    #[error("{message}")]
    Conflict {
        message: String,
        details: serde_json::Value,
    },
    /// The account is not permitted to perform the operation.
    #[error("{0}")]
    NotAuthorized(String),
    /// A submitted passphrase hash fails the strength/shape rules at signup.
    #[error("{0}")]
    PassphraseTooWeak(String),
    /// Credentials did not authenticate (wrong account or passphrase). The
    /// message is deliberately uniform so it can't distinguish the two.
    #[error("{0}")]
    NotAuthenticated(String),
    /// A rate/brute-force limit was tripped (e.g. too many failed logins for an
    /// account within the window).
    #[error("{0}")]
    RateLimited(String),
    /// The account exists but is closed.
    #[error("{0}")]
    AccountClosed(String),
    /// The write would take the account past its plan's limits (storage, or
    /// the number of connected bridges).
    #[error("{0}")]
    QuotaExceeded(String),
    /// A persistence-layer failure. Transport adapters redact these to a 500.
    #[error(transparent)]
    Db(#[from] DbError),
    /// Serialisation of an event payload or details value failed.
    #[error(transparent)]
    Json(#[from] serde_json::Error),
}

impl EngineError {
    pub fn not_found(msg: impl Into<String>) -> Self {
        Self::NotFound(msg.into())
    }

    pub fn invalid_input(msg: impl Into<String>) -> Self {
        Self::InvalidInput(msg.into())
    }

    pub fn not_authorized(msg: impl Into<String>) -> Self {
        Self::NotAuthorized(msg.into())
    }

    pub fn passphrase_too_weak(msg: impl Into<String>) -> Self {
        Self::PassphraseTooWeak(msg.into())
    }

    pub fn not_authenticated(msg: impl Into<String>) -> Self {
        Self::NotAuthenticated(msg.into())
    }

    pub fn rate_limited(msg: impl Into<String>) -> Self {
        Self::RateLimited(msg.into())
    }

    pub fn account_closed(msg: impl Into<String>) -> Self {
        Self::AccountClosed(msg.into())
    }

    pub fn quota_exceeded(msg: impl Into<String>) -> Self {
        Self::QuotaExceeded(msg.into())
    }

    pub fn conflict(msg: impl Into<String>, details: serde_json::Value) -> Self {
        Self::Conflict {
            message: msg.into(),
            details,
        }
    }
}

pub type EngineResult<T> = Result<T, EngineError>;
