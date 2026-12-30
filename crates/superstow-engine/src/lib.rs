//! `superstow-engine` — the transport-agnostic domain layer.
//!
//! All vault business logic (validation, op-row construction, snapshot
//! materialisation, multi-write orchestration, event emission) lives here, over
//! `superstow-db`. The HTTP server is a thin adapter that translates requests
//! into engine calls.
//!
//! The engine is **ciphertext-shaped**: it never encrypts. Callers hand it
//! already-sealed blobs (the web client and the bridge seal on the user's
//! machine), so the server stays zero-knowledge.

use std::sync::Arc;

use superstow_db::DbPool;
use time::{format_description::well_known::Rfc3339, OffsetDateTime};

mod auth;
pub mod billing;
pub mod bridges;
mod error;
pub mod events;
mod input;
mod key_wraps;
mod maintenance;
pub mod moves;
mod notes;
mod ops;
mod proposals;
pub mod push;
pub mod sealed;
pub mod validation;

pub use auth::DEVICE_LIFETIME_DAYS;
pub use error::{EngineError, EngineResult};
pub use events::{EventSink, NullEventSink};
pub use input::{
    ChangePassphraseInput, KdfParams, KeyWrapInput, LoginInput, NoteCreateInput, NotePatchInput,
    ProposalAcceptInput, ProposalUndoInput, SignupInput,
};
pub use notes::{HeadReader, TakenHeads};
pub use proposals::{ProposalStatusFilter, ProposalWithTarget};
pub use push::PushSubscriptionInput;

/// How many events per account the durable ring buffer retains for WS replay.
pub const EVENT_RING_CAPACITY: i64 = 1000;

/// Current UTC time as an RFC 3339 string. All engine writes stamp a single
/// `now_iso()` per operation and thread it into every row and event they touch,
/// so timestamps stay internally consistent (and undo can reverse by matching
/// the shared `resolved_at`). Lexicographic order matches chronological order.
pub(crate) fn now_iso() -> String {
    iso(OffsetDateTime::now_utc())
}

/// `at` as an RFC 3339 string, the one format every stored time uses.
pub fn iso(at: OffsetDateTime) -> String {
    at.format(&Rfc3339)
        .expect("Rfc3339 formatting is infallible")
}

/// The time `offset` from now (negative for the past), as [`iso`] writes it.
pub fn iso_in(offset: time::Duration) -> String {
    iso(OffsetDateTime::now_utc() + offset)
}

/// Default long-session lifetime in days. The composition root may override it
/// (see `AppState`'s engine wiring); the engine itself stays deployment-agnostic
/// and never reads the environment.
pub const DEFAULT_SESSION_DURATION_DAYS: i64 = 90;

/// Tunable auth policy the engine's auth methods read. Held on the engine (not
/// passed per-call) so one place owns brute-force + session-lifetime tuning.
/// Built by the composition root ([`Default`] plus any deployment overrides) —
/// the engine reads no configuration itself.
///
/// Lockout policy: a short lock that lifts on its own. Each passphrase guess
/// (login, change passphrase, delete account) reserves a failure row before the
/// hash is compared; once a budget has `login_failure_threshold` failures in
/// the last `login_failure_window`, further guesses are refused unchecked, from
/// any address, so a right guess gets the same answer as a wrong one. Refused
/// guesses are not recorded, so the lock lifts as the failures age out of the
/// window.
///
/// There are two kinds of budget. A guess that comes with a live session for
/// the same account (unlocking a signed-in device, changing the passphrase,
/// deleting the account) spends that session's own budget; any other guess
/// spends the account's. So someone who knows an account number can keep the
/// account's budget spent, and with it block a fresh sign-in on a new device,
/// but cannot stop a device that is already signed in from unlocking or from
/// managing the account. A stolen session gets one budget of guesses per
/// window and cannot mint more sessions without the passphrase.
#[derive(Debug, Clone)]
pub struct AuthPolicy {
    /// Failed passphrase guesses for an account within `login_failure_window`
    /// that lock it. While locked, the next guess is refused without being
    /// checked.
    pub login_failure_threshold: u32,
    /// Rolling window for counting per-account login failures.
    pub login_failure_window: std::time::Duration,
    /// Session lifetime (days) when "stay signed in" is on.
    pub session_duration_days: i64,
    /// Session lifetime (days) when "stay signed in" is off.
    pub short_session_days: i64,
}

impl Default for AuthPolicy {
    fn default() -> Self {
        Self {
            login_failure_threshold: 5,
            login_failure_window: std::time::Duration::from_secs(60 * 60),
            session_duration_days: DEFAULT_SESSION_DURATION_DAYS,
            short_session_days: 1,
        }
    }
}

/// The domain engine. Cheap to clone (all fields are handles). Account scope is
/// a per-call parameter, not per-instance, so one `Engine` serves every account.
#[derive(Clone)]
pub struct Engine {
    db: DbPool,
    sink: Arc<dyn EventSink>,
    auth: AuthPolicy,
    /// Whether plan limits apply. A self-hosted copy with no billing has no
    /// plans at all; the hosted service has them, taking payments or not.
    plan_limits: bool,
    /// Whether the server takes payments, so a refusal at a plan limit can
    /// offer to add time. Plans can apply before payments open.
    payments: bool,
}

impl Engine {
    pub fn new(db: DbPool, sink: Arc<dyn EventSink>, auth: AuthPolicy) -> Self {
        Self {
            db,
            sink,
            auth,
            plan_limits: false,
            payments: false,
        }
    }

    /// Turn plan limits on (the hosted service) or off.
    pub fn with_plan_limits(mut self, on: bool) -> Self {
        self.plan_limits = on;
        self
    }

    /// Say whether the server takes payments (checkout is set up).
    pub fn with_payments(mut self, on: bool) -> Self {
        self.payments = on;
        self
    }

    /// Whether plan limits apply on this server.
    pub fn plan_limits(&self) -> bool {
        self.plan_limits
    }

    /// Construct an engine with no live event fan-out (durable persistence
    /// still happens) and the default auth policy.
    #[cfg(test)]
    pub(crate) fn without_sink(db: DbPool) -> Self {
        Self {
            db,
            sink: Arc::new(NullEventSink),
            auth: AuthPolicy::default(),
            plan_limits: false,
            payments: false,
        }
    }

    /// Begin a write transaction. Domain writes run on `&mut *tx`; the durable
    /// `events::insert` for any emitted event goes in the **same** transaction,
    /// so a WS-replay client and a live subscriber only ever see committed
    /// state. Thin wrapper over [`superstow_db::begin`] so every method reads
    /// uniformly.
    async fn begin(&self) -> EngineResult<sqlx::Transaction<'static, sqlx::Sqlite>> {
        Ok(superstow_db::begin(&self.db).await?)
    }

    /// Commit a write, then fan out live every event its transaction recorded
    /// on `events`. Each payload is the exact string the ring holds, and the
    /// live frame carries the id the insert returned, as a replayed one does,
    /// so a client can resume from the last it saw. Nothing is sent when the
    /// commit fails.
    ///
    /// All of a write's events are sent together, before the prune and with no
    /// await between the commit and the sends, so another write cannot land
    /// between them. The best-effort ring-buffer prune follows: a prune failure
    /// must never fail the already-committed write.
    async fn commit_and_emit(
        &self,
        tx: sqlx::Transaction<'static, sqlx::Sqlite>,
        account_id: &str,
        events: events::EventBatch,
    ) -> EngineResult<()> {
        tx.commit().await.map_err(superstow_db::DbError::from)?;
        for (event_id, payload) in events.into_inner() {
            self.sink.emit(
                account_id,
                Arc::new(events::with_event_id(&payload, event_id)),
            );
        }
        let _ = superstow_db::events::prune(&self.db, account_id, EVENT_RING_CAPACITY).await;
        Ok(())
    }
}
