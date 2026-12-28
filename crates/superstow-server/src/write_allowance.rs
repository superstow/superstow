//! How much content one account may send in a day.
//!
//! The storage limit counts each note's current body only. Its earlier
//! versions (all kept for a day), the ops behind them and settled proposals
//! are not counted, so saves of the same size over and over would fill the
//! disk without ever passing it. This bounds the bytes written instead,
//! whatever they become.
//!
//! In memory, so a restart starts everyone afresh. A server without plans has
//! no allowance, as it has no storage limit.

use std::time::Duration;

use axum::{
    async_trait,
    body::{Body, Bytes},
    extract::{FromRequest, Request},
    response::{IntoResponse, Response},
    Json,
};
use serde::de::DeserializeOwned;

use crate::auth::AuthContext;
use crate::error::{ApiError, ApiResult};
use crate::rate_limit::RateLimiter;
use crate::routes::bridge::BridgeContext;
use crate::state::AppState;

const DAY: Duration = Duration::from_secs(24 * 60 * 60);
const GIB: u64 = 1024 * 1024 * 1024;

/// A day on the free plan. Each autosave sends the whole note, sealed, 1.5 s
/// after typing pauses. Filling the plan's 100 MB by import takes about a
/// tenth of this; the rest is some 7,000 saves of a 100 KB note, or a save
/// every 4 seconds for 8 hours.
pub const FREE_DAILY_WRITE_BYTES: u64 = GIB;
/// A day with paid time: importing the plan's full 5 GB, with the JSON around
/// it, and as much again.
pub const PAID_DAILY_WRITE_BYTES: u64 = 10 * GIB;
/// Added to every write for the rows it makes besides its content (ids,
/// times, indexes, the event), so that tiny writes are not nearly free.
pub const WRITE_OVERHEAD_BYTES: u64 = 1024;

/// Which limit a refusal is about, in its details (`limit`): the app words
/// this one for the person.
const DAILY_WRITES: &str = "daily_writes";

/// The bytes each account has sent in its current day, which starts at its
/// first write (a fixed window, as in [`RateLimiter`]: two days' worth can
/// fall either side of a boundary). Free and paid count apart, so buying time
/// starts a new day.
#[derive(Debug)]
pub struct WriteAllowance {
    free: RateLimiter<String>,
    paid: RateLimiter<String>,
}

impl WriteAllowance {
    pub fn new(free: u64, paid: u64) -> Self {
        Self {
            free: RateLimiter::new(free, DAY),
            paid: RateLimiter::new(paid, DAY),
        }
    }
}

impl Default for WriteAllowance {
    fn default() -> Self {
        Self::new(FREE_DAILY_WRITE_BYTES, PAID_DAILY_WRITE_BYTES)
    }
}

/// Take `bytes` from the account's allowance for today, or refuse. A refused
/// write takes nothing, so a smaller one may still fit.
async fn spend(state: &AppState, account_id: &str, bytes: usize) -> ApiResult<()> {
    let plan = state.engine.plan(account_id).await?;
    if plan.storage_limit.is_none() {
        return Ok(());
    }
    let allowance = if plan.paid {
        &state.write_allowance.paid
    } else {
        &state.write_allowance.free
    };
    allowance
        .try_spend(account_id.to_string(), bytes as u64 + WRITE_OVERHEAD_BYTES)
        .map_err(|wait| {
            ApiError::rate_limited_for("this account has saved too much today", wait)
                .with_detail("limit", DAILY_WRITES)
        })
}

/// The JSON body of a route that stores what it is sent, taken from the
/// account's daily allowance: the bytes received, once they are all here and
/// before they are parsed. They stay spent if the request then fails, so
/// failing on purpose saves nothing. Every such route takes its body through
/// this instead of [`Json`], which otherwise reads and refuses it the same.
pub struct MeteredJson<T>(pub T);

#[async_trait]
impl<T: DeserializeOwned> FromRequest<AppState> for MeteredJson<T> {
    type Rejection = Response;

    async fn from_request(req: Request, state: &AppState) -> Result<Self, Response> {
        let account_id = account_of(&req)
            .ok_or_else(|| ApiError::not_authenticated("not signed in").into_response())?;
        let (parts, body) = req.into_parts();
        // Held to the route's own body limit, as `Json` is.
        let bytes = Bytes::from_request(Request::from_parts(parts.clone(), body), state)
            .await
            .map_err(IntoResponse::into_response)?;
        spend(state, &account_id, bytes.len())
            .await
            .map_err(IntoResponse::into_response)?;
        let Json(value) = Json::from_request(Request::from_parts(parts, Body::from(bytes)), state)
            .await
            .map_err(IntoResponse::into_response)?;
        Ok(Self(value))
    }
}

/// The account the request's credential belongs to: a browser session's, or a
/// bridge's.
fn account_of(req: &Request) -> Option<String> {
    let ext = req.extensions();
    ext.get::<AuthContext>()
        .map(|ctx| &ctx.account_id)
        .or_else(|| ext.get::<BridgeContext>().map(|ctx| &ctx.bridge.account_id))
        .cloned()
}
