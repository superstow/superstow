//! How much content one account may send in a day.
//!
//! The storage limit counts each note's current body only. Its earlier
//! versions (all kept for a day), the ops behind them and settled proposals
//! (kept for 30 days) are not counted, so saves of the same size over and over
//! would fill the disk without ever passing it. This bounds the bytes written
//! instead, whatever they become.
//!
//! What a request is for ([`Purpose`]) has an allowance of its own, so that
//! nothing a bridge sends, and no run of saves, can stop the person taking
//! sharing back, deleting notes or moving to a new shared key.
//!
//! Many free accounts would multiply the limit, so each has only its first
//! 200 MiB a day to itself. Past that it also draws from one pool all free
//! accounts share. Nobody else's traffic can touch the first part, and all of
//! them together write at most 200 MiB each plus the pool.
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
use superstow_engine::{
    bridges::BridgeProposalInput, sealed::BatchInput, NoteCreateInput, NotePatchInput,
    ProposalAcceptInput,
};

use crate::auth::AuthContext;
use crate::error::{ApiError, ApiResult};
use crate::rate_limit::RateLimiter;
use crate::routes::bridge::BridgeContext;
use crate::state::AppState;
use crate::wire::ProposalRejectRequest;
use crate::{BATCH_BODY_LIMIT, NOTE_BODY_LIMIT};

const HOUR: Duration = Duration::from_secs(60 * 60);
const DAY: Duration = Duration::from_secs(24 * 60 * 60);
const MIB: u64 = 1024 * 1024;
const GIB: u64 = 1024 * MIB;

/// Bytes an account may send in a day for one [`Purpose`].
#[derive(Debug, Clone, Copy)]
pub struct Limits {
    /// Of `free`, what no other account can use up: the rest also draws from
    /// the pool. Larger than any one request the route takes, so that a write
    /// refused for the pool fits once the account's own day starts again.
    pub own: u64,
    pub free: u64,
    pub paid: u64,
}

/// Saves. Each autosave sends the whole note, sealed, 1.5 s after typing
/// pauses. On the free plan, filling the 100 MB by import takes about an
/// eighth of the day, nearly all of it the account's own; the rest is some
/// 7,000 saves of a 100 KB note, or a save every 4 seconds for 8 hours. Paid:
/// importing the plan's full 5 GB, with the JSON around it, and as much again.
pub const SAVE_LIMITS: Limits = Limits {
    own: 120 * MIB,
    free: GIB,
    paid: 10 * GIB,
};
/// Changes to the vault. Sharing or un-sharing a note sends its body again, so
/// this is a free account's whole 100 MB shared and taken back twice, or a
/// paid one's 5 GB shared and taken back.
pub const VAULT_LIMITS: Limits = Limits {
    own: 40 * MIB,
    free: 512 * MIB,
    paid: 10 * GIB,
};
/// Agents' proposals. Each can carry the note's body twice: some 2,000 edits
/// of a 50 KB note on the free plan.
pub const PROPOSAL_LIMITS: Limits = Limits {
    own: 40 * MIB,
    free: 256 * MIB,
    paid: 2 * GIB,
};
/// A day's writes by all free accounts together, past the part that is each
/// one's own. A fraction of the disk, so the daily check of its free space
/// sees a flood long before it is full.
pub const FREE_POOL_BYTES: u64 = 20 * GIB;
/// Added to every write for the rows it makes besides its content (ids,
/// times, indexes, the event), so that tiny writes are not nearly free.
/// Measured, no route stores much more than twice what it is charged.
pub const WRITE_OVERHEAD_BYTES: u64 = 1024;

/// See [`Limits::own`].
const _: () = {
    assert!(SAVE_LIMITS.own > NOTE_BODY_LIMIT as u64 + WRITE_OVERHEAD_BYTES);
    assert!(VAULT_LIMITS.own > BATCH_BODY_LIMIT as u64 + WRITE_OVERHEAD_BYTES);
    assert!(PROPOSAL_LIMITS.own > BATCH_BODY_LIMIT as u64 + WRITE_OVERHEAD_BYTES);
};

/// What a request that stores content is for. Each has its own allowance.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Purpose {
    /// The person writing: a new note, a save, settling a proposal.
    Save,
    /// The batch: moving, sharing, un-sharing, trashing and deleting notes,
    /// and moving to a new shared key.
    Vault,
    /// An agent writing, through a bridge.
    Proposal,
}

/// The body of a route that stores what it is sent, and what it is for.
pub trait Metered: DeserializeOwned {
    const PURPOSE: Purpose;
}

impl Metered for NoteCreateInput {
    const PURPOSE: Purpose = Purpose::Save;
}
impl Metered for NotePatchInput {
    const PURPOSE: Purpose = Purpose::Save;
}
impl Metered for ProposalAcceptInput {
    const PURPOSE: Purpose = Purpose::Save;
}
impl Metered for ProposalRejectRequest {
    const PURPOSE: Purpose = Purpose::Save;
}
impl Metered for BatchInput {
    const PURPOSE: Purpose = Purpose::Vault;
}
impl Metered for BridgeProposalInput {
    const PURPOSE: Purpose = Purpose::Proposal;
}

/// Why a write was refused, and how long until it would be taken.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refused {
    /// The account has sent all it may today.
    Account(Duration),
    /// It has sent what is its own, and the pool is empty.
    Pool(Duration),
}

impl From<Refused> for ApiError {
    /// The details' `limit` says which it was: the app words both itself.
    fn from(refused: Refused) -> Self {
        let (message, wait, limit) = match refused {
            Refused::Account(wait) => {
                ("this account has sent too much today", wait, "daily_writes")
            }
            Refused::Pool(wait) => (
                "free accounts have sent too much today",
                wait,
                "shared_daily_writes",
            ),
        };
        ApiError::rate_limited_for(message, wait).with_detail("limit", limit)
    }
}

#[derive(Debug)]
struct Allowance {
    own: u64,
    free: RateLimiter<String>,
    paid: RateLimiter<String>,
}

/// The bytes each account has sent in its current day, which starts at its
/// first write (a fixed window, as in [`RateLimiter`]: two days' worth can
/// fall either side of a boundary). Free and paid count apart, so buying time
/// starts a new day.
#[derive(Debug)]
pub struct WriteAllowance {
    saves: Allowance,
    vault: Allowance,
    proposals: Allowance,
    pool: RateLimiter<()>,
    /// One log line an hour while the pool is empty: it is the sign that
    /// someone is filling the disk with free accounts.
    pool_alarm: RateLimiter<()>,
}

impl WriteAllowance {
    /// `limits` says what each purpose may take, and `pool` what free accounts
    /// share.
    pub fn new(limits: impl Fn(Purpose) -> Limits, pool: u64) -> Self {
        let allowance = |purpose| {
            let Limits { own, free, paid } = limits(purpose);
            Allowance {
                own,
                free: RateLimiter::new(free, DAY),
                paid: RateLimiter::new(paid, DAY),
            }
        };
        Self {
            saves: allowance(Purpose::Save),
            vault: allowance(Purpose::Vault),
            proposals: allowance(Purpose::Proposal),
            pool: RateLimiter::new(pool, DAY),
            pool_alarm: RateLimiter::new(1, HOUR),
        }
    }

    /// Take `cost` from what the account may send today, or refuse. A refused
    /// write takes nothing, so a smaller one may still fit.
    fn spend(
        &self,
        purpose: Purpose,
        account_id: &str,
        paid: bool,
        cost: u64,
    ) -> Result<(), Refused> {
        let allowance = match purpose {
            Purpose::Save => &self.saves,
            Purpose::Vault => &self.vault,
            Purpose::Proposal => &self.proposals,
        };
        let account = account_id.to_string();
        if paid {
            return allowance
                .paid
                .try_spend(account, cost)
                .map(|_| ())
                .map_err(Refused::Account);
        }
        let spent = allowance
            .free
            .try_spend(account.clone(), cost)
            .map_err(Refused::Account)?;
        let shared = spent.total.saturating_sub(allowance.own).min(cost);
        if shared == 0 {
            return Ok(());
        }
        self.pool.try_spend((), shared).map(|_| ()).map_err(|wait| {
            allowance.free.refund_spent(&account, cost);
            if self.pool_alarm.try_acquire(()).is_ok() {
                eprintln!("write allowance: free accounts have used up their shared pool");
            }
            // Whichever comes first: the pool fills again, or the account's
            // own day starts again.
            Refused::Pool(wait.min(spent.left))
        })
    }
}

impl Default for WriteAllowance {
    fn default() -> Self {
        Self::new(
            |purpose| match purpose {
                Purpose::Save => SAVE_LIMITS,
                Purpose::Vault => VAULT_LIMITS,
                Purpose::Proposal => PROPOSAL_LIMITS,
            },
            FREE_POOL_BYTES,
        )
    }
}

/// Charge a request of `bytes` to the account, on a server with plans.
async fn charge(
    state: &AppState,
    purpose: Purpose,
    account_id: &str,
    bytes: usize,
) -> ApiResult<()> {
    let plan = state.engine.plan(account_id).await?;
    if plan.storage_limit.is_none() {
        return Ok(());
    }
    let cost = bytes as u64 + WRITE_OVERHEAD_BYTES;
    Ok(state
        .write_allowance
        .spend(purpose, account_id, plan.paid, cost)?)
}

/// The JSON body of a route that stores what it is sent, taken from the
/// account's daily allowance: the bytes received, once they are all here and
/// before they are parsed. They stay spent if the request then fails, so
/// failing on purpose saves nothing. Every such route takes its body through
/// this instead of [`Json`], which otherwise reads and refuses it the same.
pub struct MeteredJson<T>(pub T);

#[async_trait]
impl<T: Metered> FromRequest<AppState> for MeteredJson<T> {
    type Rejection = Response;

    async fn from_request(req: Request, state: &AppState) -> Result<Self, Response> {
        let account_id = account_of(&req)
            .ok_or_else(|| ApiError::not_authenticated("not signed in").into_response())?;
        let (parts, body) = req.into_parts();
        // Held to the route's own body limit, as `Json` is.
        let bytes = Bytes::from_request(Request::from_parts(parts.clone(), body), state)
            .await
            .map_err(IntoResponse::into_response)?;
        charge(state, T::PURPOSE, &account_id, bytes.len())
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

#[cfg(test)]
mod tests {
    use super::*;

    /// A write refused for the pool is taken again when the pool fills or when
    /// the account's own day restarts, and the wait is the sooner of the two.
    #[test]
    fn a_wait_for_the_pool_ends_with_the_sooner_day() {
        const APART: Duration = Duration::from_millis(40);
        let limits = |_| Limits {
            own: 10,
            free: 100,
            paid: 100,
        };
        for pool_first in [true, false] {
            let allowance = WriteAllowance::new(limits, 20);
            let spend = |who: &str, cost| allowance.spend(Purpose::Save, who, false, cost);
            let drain_pool = || spend("other", 30).unwrap();
            let start_own_day = || spend("mine", 10).unwrap();
            if pool_first {
                drain_pool();
            } else {
                start_own_day();
            }
            std::thread::sleep(APART);
            if pool_first {
                start_own_day();
            } else {
                drain_pool();
            }
            let Err(Refused::Pool(wait)) = spend("mine", 1) else {
                panic!("the pool is empty");
            };
            assert!(wait <= DAY - APART, "pool first: {pool_first}, {wait:?}");
        }
    }
}
