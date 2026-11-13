//! Shared application state. Cloned cheaply into every handler via Axum's
//! `State<AppState>` extractor.

use std::sync::Arc;
use std::time::Duration;

use superstow_db::DbPool;
use superstow_engine::{AuthPolicy, Engine, FnEventSink};

use crate::billing::DodoConfig;
use crate::event_bus::EventBus;
use crate::rate_limit::{IpRateLimiter, RateLimiter};

/// Resolve the engine's [`AuthPolicy`], applying deployment overrides here at
/// the composition root so the engine stays configuration-agnostic. `SESSION_DURATION_DAYS`
/// overrides the long-session lifetime for self-hosters with stricter policies;
/// it must parse as a positive integer, and is read once at startup.
fn auth_policy() -> AuthPolicy {
    let session_duration_days = std::env::var("SESSION_DURATION_DAYS")
        .ok()
        .and_then(|s| s.parse::<i64>().ok())
        .filter(|&n| n > 0)
        .unwrap_or(superstow_engine::DEFAULT_SESSION_DURATION_DAYS);
    AuthPolicy {
        session_duration_days,
        ..AuthPolicy::default()
    }
}

/// The signup invite code, if this server requires one. Surrounding
/// whitespace is dropped (an env file's stray space must not lock everyone
/// out), and a blank value means no code.
fn invite_code_from_env() -> Option<Arc<str>> {
    let code = std::env::var("SIGNUP_INVITE_CODE").ok()?;
    let code = code.trim();
    (!code.is_empty()).then(|| Arc::from(code))
}

/// Build an [`Engine`] whose live event fan-out is bound to `event_bus`, so a
/// write committed through the engine reaches the same subscribers the WS layer
/// serves. `EventBus::publish` and `EventSink::emit` share the
/// `(&str, Arc<String>)` shape, so the sink is a one-line forward.
fn engine_for(db: DbPool, event_bus: &Arc<EventBus>) -> Engine {
    let bus = event_bus.clone();
    let sink = Arc::new(FnEventSink(
        move |account_id: &str, payload: Arc<String>| bus.publish(account_id, payload),
    ));
    Engine::new(db, sink, auth_policy())
}

#[derive(Clone)]
pub struct AppState {
    pub event_bus: Arc<EventBus>,
    /// Transport-agnostic domain layer. Handlers call into it and translate
    /// [`superstow_engine::EngineError`] to [`crate::error::ApiError`] via `?`.
    pub engine: Engine,
    pub login_params_limiter: Arc<IpRateLimiter>,
    /// Caps login attempts per source IP regardless of which account_id is
    /// targeted. Prevents account-id enumeration via the response oracle
    /// and bounds brute force from a single source.
    pub login_limiter: Arc<IpRateLimiter>,
    /// Passphrase guesses per host (an IPv6 /64), where something else
    /// already bounds what they write: change-passphrase and delete-account
    /// (signed in, with per-session budgets), and a known device's sign-in
    /// once its /48's `login_limiter` budget is spent. So a neighbour in the
    /// same /48 cannot refuse them.
    pub host_guess_limiter: Arc<IpRateLimiter>,
    /// Signups per source IP: each one creates an account.
    pub signup_limiter: Arc<IpRateLimiter>,
    /// The code a signup must carry, from `SIGNUP_INVITE_CODE`. `None` (unset
    /// or blank) leaves signups open, for self-hosters and development.
    pub signup_invite_code: Option<Arc<str>>,
    /// Bridge approval requests per source IP: unauthenticated, so bounded.
    pub bridge_request_limiter: Arc<IpRateLimiter>,
    /// Polls of a pending request per source IP: a bridge polls every few
    /// seconds while it waits, so this is its own budget.
    pub bridge_poll_limiter: Arc<IpRateLimiter>,
    /// Lookups of a pending request by code, per signed-in account.
    pub bridge_find_limiter: Arc<RateLimiter<String>>,
    /// Bridge approvals per signed-in account.
    pub bridge_approve_limiter: Arc<RateLimiter<String>>,
    /// Calls per bridge (keyed by its pairing id), whatever its source.
    pub bridge_limiter: Arc<RateLimiter<String>>,
    /// Dodo Payments, when this server takes payments (see `billing.rs`).
    pub dodo: Option<Arc<DodoConfig>>,
    /// Outbound HTTP, to the payment provider.
    pub http: reqwest::Client,
    /// Checkouts per account: each one is a request to the provider.
    pub checkout_limiter: Arc<RateLimiter<String>>,
    /// How often the WS handler sends Ping frames. Override in tests to
    /// run the heartbeat cycle without wall-clock delays.
    pub ws_ping_interval: Duration,
}

impl AppState {
    pub fn new(db: DbPool) -> Self {
        let event_bus = Arc::new(EventBus::new());
        let setup = DodoConfig::from_env();
        let line = crate::billing::billing_status_line(&setup);
        match &setup {
            Err(crate::billing::BillingOff::Missing(_) | crate::billing::BillingOff::WrongMode) => {
                eprintln!("{line}")
            }
            _ => println!("{line}"),
        }
        let dodo = setup.ok().map(Arc::new);
        // Plans limit anyone only where they can be paid for.
        let engine = engine_for(db.clone(), &event_bus).with_plan_limits(dodo.is_some());
        Self {
            event_bus,
            engine,
            login_params_limiter: Arc::new(IpRateLimiter::new(20, Duration::from_secs(60))),
            login_limiter: Arc::new(IpRateLimiter::new(20, Duration::from_secs(60))),
            host_guess_limiter: Arc::new(IpRateLimiter::new(20, Duration::from_secs(60))),
            signup_limiter: Arc::new(IpRateLimiter::new(10, Duration::from_secs(3600))),
            signup_invite_code: invite_code_from_env(),
            bridge_request_limiter: Arc::new(IpRateLimiter::new(10, Duration::from_secs(600))),
            bridge_limiter: Arc::new(RateLimiter::new(240, Duration::from_secs(60))),
            bridge_poll_limiter: Arc::new(IpRateLimiter::new(60, Duration::from_secs(60))),
            bridge_find_limiter: Arc::new(RateLimiter::new(30, Duration::from_secs(60))),
            bridge_approve_limiter: Arc::new(RateLimiter::new(10, Duration::from_secs(3600))),
            dodo,
            http: reqwest::Client::new(),
            checkout_limiter: Arc::new(RateLimiter::new(10, Duration::from_secs(3600))),
            ws_ping_interval: Duration::from_secs(30),
        }
    }

    /// Test-friendly variant with rate limits effectively disabled so a
    /// burst of requests inside a single test doesn't trip them. Always
    /// available — production code can use it too if it wants an "off"
    /// limiter, though [`AppState::new`] is the production default.
    pub fn for_tests(db: DbPool) -> Self {
        let event_bus = Arc::new(EventBus::new());
        let engine = engine_for(db.clone(), &event_bus);
        Self {
            event_bus,
            engine,
            login_params_limiter: Arc::new(IpRateLimiter::new(10_000, Duration::from_secs(60))),
            login_limiter: Arc::new(IpRateLimiter::new(10_000, Duration::from_secs(60))),
            host_guess_limiter: Arc::new(IpRateLimiter::new(10_000, Duration::from_secs(60))),
            signup_limiter: Arc::new(IpRateLimiter::new(10_000, Duration::from_secs(60))),
            signup_invite_code: None,
            bridge_request_limiter: Arc::new(IpRateLimiter::new(10_000, Duration::from_secs(60))),
            bridge_limiter: Arc::new(RateLimiter::new(10_000, Duration::from_secs(60))),
            bridge_poll_limiter: Arc::new(IpRateLimiter::new(10_000, Duration::from_secs(60))),
            bridge_find_limiter: Arc::new(RateLimiter::new(10_000, Duration::from_secs(60))),
            bridge_approve_limiter: Arc::new(RateLimiter::new(10_000, Duration::from_secs(60))),
            dodo: None,
            http: reqwest::Client::new(),
            checkout_limiter: Arc::new(RateLimiter::new(10_000, Duration::from_secs(60))),
            ws_ping_interval: Duration::from_secs(30),
        }
    }
}
