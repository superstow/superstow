//! Request/response shapes for the HTTP API. Field names match the
//! TypeScript `apps/web/src/lib/api/types.ts` contract byte-for-byte —
//! these structs are the Rust side of the same wire format.

use mondview_db::AccountStatus;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct KdfParams {
    pub algorithm: String, // "argon2id"
    pub v: u32,            // 19 (Argon2 algorithm version)
    pub t: u32,
    pub m: u32,
    pub p: u32,
    pub salt: String, // base64; 16 raw bytes
}

#[derive(Debug, Clone, Serialize)]
pub struct Account {
    pub account_id: String,
    pub status: AccountStatus,
    pub paid_through_at: Option<String>,
    pub last_login_at: Option<String>,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct Session {
    pub session_id: String,
    pub account_id: String,
    pub created_at: String,
    pub last_seen_at: String,
    pub user_agent: Option<String>,
    pub is_current: bool,
}

#[derive(Debug, Clone, Deserialize)]
pub struct AuthSignupRequest {
    pub passphrase_hash: String,
    pub kdf_params: KdfParams,
}

#[derive(Debug, Clone, Serialize)]
pub struct AuthSignupResponse {
    pub account: Account,
    pub session: Session,
    pub bearer_token: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct AuthLoginParamsQuery {
    pub account_id: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct AuthLoginParamsResponse {
    pub kdf_params: KdfParams,
}

#[derive(Debug, Clone, Deserialize)]
pub struct AuthLoginRequest {
    pub account_id: String,
    pub passphrase_hash: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct AuthLoginResponse {
    pub account: Account,
    pub session: Session,
    pub bearer_token: String,
}
