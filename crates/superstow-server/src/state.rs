//! Shared application state. Cloned cheaply into every handler via Axum's
//! `State<AppState>` extractor.

use std::sync::Arc;
use std::time::Duration;

use superstow_db::DbPool;
use superstow_engine::{AuthPolicy, Engine, EventSink};

use tokio::sync::mpsc;

use crate::billing::DodoConfig;
use crate::event_bus::EventBus;
use crate::push::{
    dispatcher, Clock, Dispatcher, HttpSender, Presence, PushConfig, PushSender, PushService,
    SystemClock,
};
use crate::rate_limit::{IpRateLimiter, RateLimiter};
use crate::write_allowance::WriteAllowance;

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

/// Whether `PLAN_LIMITS=on` asks for plan limits without payments: the hosted
/// service's free plan, open before its paid plans are. Anything else leaves
/// the default, which is plans only where they can be paid for.
fn plan_limits_from_env() -> bool {
    plan_limits_from(std::env::var("PLAN_LIMITS").ok().as_deref())
}

/// [`plan_limits_from_env`] for a given value of `PLAN_LIMITS`.
fn plan_limits_from(value: Option<&str>) -> bool {
    value.is_some_and(|v| v.trim() == "on")
}

/// Accounts created an hour when `SIGNUPS_PER_HOUR` says nothing. Well above
/// a busy launch hour, and it takes 50 IPv4 addresses at 10 each, or 17 IPv6
/// /48s at 30 each, to reach.
const DEFAULT_SIGNUPS_PER_HOUR: u32 = 500;

/// The hourly sign-up ceiling for a given value of `SIGNUPS_PER_HOUR`: a
/// positive whole number, or the default for anything else.
fn signups_per_hour_from(value: Option<&str>) -> u32 {
    value
        .and_then(|v| v.trim().parse().ok())
        .filter(|&n| n > 0)
        .unwrap_or(DEFAULT_SIGNUPS_PER_HOUR)
}

/// Where the engine's events go besides the realtime connection: the push
/// dispatcher's queue, when push is on.
type PushQueue = mpsc::Sender<(String, Arc<String>)>;

/// Build an [`Engine`] whose live event fan-out is bound to `event_bus`, so a
/// write committed through the engine reaches the same subscribers the WS layer
/// serves.
fn engine_for(db: DbPool, event_bus: &Arc<EventBus>, push: Option<PushQueue>) -> Engine {
    let bus = event_bus.clone();
    Engine::new(db, Arc::new(LiveSink { bus, push }), auth_policy())
}

/// What the engine announces, handed to the open sockets.
///
/// With push on, an event that names a bridge is also handed to the push
/// dispatcher, without waiting: a full queue drops it rather than hold up a
/// write.
struct LiveSink {
    bus: Arc<EventBus>,
    push: Option<PushQueue>,
}

impl EventSink for LiveSink {
    fn emit(&self, account_id: &str, payload: Arc<String>) {
        if let Some(push) = &self.push {
            if payload.contains("\"bridge_id\"") {
                if let Err(err) = push.try_send((account_id.to_string(), payload.clone())) {
                    let why = match err {
                        mpsc::error::TrySendError::Full(_) => "its queue is full",
                        mpsc::error::TrySendError::Closed(_) => "it has stopped",
                    };
                    eprintln!("push: an event did not reach the dispatcher, {why}");
                }
            }
        }
        self.bus.publish(account_id, payload)
    }

    fn sessions_ended(&self, account_id: &str) {
        self.bus.sessions_ended(account_id)
    }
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
    /// Sign-up attempts per host (an IPv4 address or an IPv6 /64).
    pub signup_limiter: Arc<IpRateLimiter>,
    /// Sign-up attempts per IPv6 /48, so the 65,536 /64s of an ordinary
    /// hosting allocation are not as many budgets. Looser than the host's, so
    /// one host cannot refuse its neighbours; IPv4 never reaches it.
    pub signup_network_limiter: Arc<IpRateLimiter>,
    /// Accounts created an hour by everyone together, from
    /// `SIGNUPS_PER_HOUR`: the brake on someone with many networks. Only a
    /// sign-up that makes an account counts, so refused ones cannot spend it.
    pub signup_ceiling: Arc<RateLimiter<()>>,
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
    /// Bytes of content each account may send in a day, on a server with
    /// plans.
    pub write_allowance: Arc<WriteAllowance>,
    /// Dodo Payments, when this server takes payments (see `billing.rs`).
    pub dodo: Option<Arc<DodoConfig>>,
    /// Outbound HTTP, to the payment provider.
    pub http: reqwest::Client,
    /// Checkouts per account: each one is a request to the provider.
    pub checkout_limiter: Arc<RateLimiter<String>>,
    /// How often the WS handler sends Ping frames. Override in tests to
    /// run the heartbeat cycle without wall-clock delays.
    pub ws_ping_interval: Duration,
    /// Which sessions have the app open and in front of the person.
    pub presence: Arc<Presence>,
    /// Web Push, when this server has a VAPID key (see `push`).
    pub push: Option<Arc<PushService>>,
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
        let push_setup = PushConfig::from_env();
        let line = crate::push::push_status_line(&push_setup);
        match &push_setup {
            Ok(_) | Err(crate::push::PushOff::NoKey) => println!("{line}"),
            Err(_) => eprintln!("{line}"),
        }
        let (push_queue, push_events) = match push_setup {
            Ok(config) => {
                let (tx, rx) = mpsc::channel(dispatcher::QUEUE);
                (Some(tx), Some((Arc::new(config), rx)))
            }
            Err(_) => (None, None),
        };
        // Plans limit anyone where they can be paid for, or where the
        // operator turns them on ahead of taking payments.
        let plan_limits = dodo.is_some() || plan_limits_from_env();
        if plan_limits && dodo.is_none() {
            println!("plan limits: on, without payments (PLAN_LIMITS=on)");
        }
        let engine = engine_for(db.clone(), &event_bus, push_queue)
            .with_plan_limits(plan_limits)
            .with_payments(dodo.is_some());
        let presence = Arc::new(Presence::new());
        let push = push_events.map(|(config, events)| {
            let sender: Arc<dyn PushSender> = Arc::new(HttpSender::new(&config));
            let dispatcher = Dispatcher::new(
                events,
                engine.clone(),
                sender.clone(),
                presence.clone(),
                Arc::new(SystemClock::new()),
                config.clone(),
            );
            tokio::spawn(dispatcher.run());
            Arc::new(PushService::new(config, sender))
        });
        Self {
            event_bus,
            engine,
            login_params_limiter: Arc::new(IpRateLimiter::new(20, Duration::from_secs(60))),
            login_limiter: Arc::new(IpRateLimiter::new(20, Duration::from_secs(60))),
            host_guess_limiter: Arc::new(IpRateLimiter::new(20, Duration::from_secs(60))),
            signup_limiter: Arc::new(IpRateLimiter::new(10, Duration::from_secs(3600))),
            signup_network_limiter: Arc::new(IpRateLimiter::new(30, Duration::from_secs(3600))),
            signup_ceiling: Arc::new(RateLimiter::new(
                signups_per_hour_from(std::env::var("SIGNUPS_PER_HOUR").ok().as_deref()).into(),
                Duration::from_secs(3600),
            )),
            signup_invite_code: invite_code_from_env(),
            bridge_request_limiter: Arc::new(IpRateLimiter::new(10, Duration::from_secs(600))),
            bridge_limiter: Arc::new(RateLimiter::new(240, Duration::from_secs(60))),
            bridge_poll_limiter: Arc::new(IpRateLimiter::new(60, Duration::from_secs(60))),
            bridge_find_limiter: Arc::new(RateLimiter::new(30, Duration::from_secs(60))),
            bridge_approve_limiter: Arc::new(RateLimiter::new(10, Duration::from_secs(3600))),
            write_allowance: Arc::new(WriteAllowance::default()),
            dodo,
            http: reqwest::Client::new(),
            checkout_limiter: Arc::new(RateLimiter::new(10, Duration::from_secs(3600))),
            ws_ping_interval: Duration::from_secs(30),
            presence,
            push,
        }
    }

    /// Test-friendly variant with rate limits effectively disabled so a
    /// burst of requests inside a single test doesn't trip them. Always
    /// available — production code can use it too if it wants an "off"
    /// limiter, though [`AppState::new`] is the production default.
    pub fn for_tests(db: DbPool) -> Self {
        let event_bus = Arc::new(EventBus::new());
        let engine = engine_for(db.clone(), &event_bus, None);
        Self {
            event_bus,
            engine,
            login_params_limiter: Arc::new(IpRateLimiter::new(10_000, Duration::from_secs(60))),
            login_limiter: Arc::new(IpRateLimiter::new(10_000, Duration::from_secs(60))),
            host_guess_limiter: Arc::new(IpRateLimiter::new(10_000, Duration::from_secs(60))),
            signup_limiter: Arc::new(IpRateLimiter::new(10_000, Duration::from_secs(60))),
            signup_network_limiter: Arc::new(IpRateLimiter::new(10_000, Duration::from_secs(60))),
            signup_ceiling: Arc::new(RateLimiter::new(10_000, Duration::from_secs(60))),
            signup_invite_code: None,
            bridge_request_limiter: Arc::new(IpRateLimiter::new(10_000, Duration::from_secs(60))),
            bridge_limiter: Arc::new(RateLimiter::new(10_000, Duration::from_secs(60))),
            bridge_poll_limiter: Arc::new(IpRateLimiter::new(10_000, Duration::from_secs(60))),
            bridge_find_limiter: Arc::new(RateLimiter::new(10_000, Duration::from_secs(60))),
            bridge_approve_limiter: Arc::new(RateLimiter::new(10_000, Duration::from_secs(60))),
            write_allowance: Arc::new(WriteAllowance::default()),
            dodo: None,
            http: reqwest::Client::new(),
            checkout_limiter: Arc::new(RateLimiter::new(10_000, Duration::from_secs(60))),
            ws_ping_interval: Duration::from_secs(30),
            presence: Arc::new(Presence::new()),
            push: None,
        }
    }

    /// [`Self::for_tests`] with push on, sending through `sender` and timing
    /// bursts by `clock`. The dispatcher comes back unstarted, for the test
    /// to drive: `pump` takes in the events the app's writes emitted, and
    /// `due` says what to send once the clock has moved.
    pub fn for_tests_with_push(
        db: DbPool,
        config: PushConfig,
        sender: Arc<dyn PushSender>,
        clock: Arc<dyn Clock>,
    ) -> (Self, Dispatcher) {
        let mut state = Self::for_tests(db.clone());
        let (tx, rx) = mpsc::channel(dispatcher::QUEUE);
        state.engine = engine_for(db, &state.event_bus, Some(tx));
        let config = Arc::new(config);
        let dispatcher = Dispatcher::new(
            rx,
            state.engine.clone(),
            sender.clone(),
            state.presence.clone(),
            clock,
            config.clone(),
        );
        state.push = Some(Arc::new(PushService::new(config, sender)));
        (state, dispatcher)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Only `on` turns plans on without payments; anything else, or nothing,
    /// leaves plans to wherever payments are set up.
    #[test]
    fn plan_limits_turn_on_only_for_on() {
        let cases: &[(Option<&str>, bool)] = &[
            (Some("on"), true),
            (Some(" on\n"), true),
            (None, false),
            (Some(""), false),
            (Some("off"), false),
            (Some("ON"), false),
            (Some("true"), false),
            (Some("1"), false),
        ];
        for (value, on) in cases {
            assert_eq!(plan_limits_from(*value), *on, "PLAN_LIMITS={value:?}");
        }
    }

    /// A typo must leave the default ceiling, never none and never zero.
    #[test]
    fn signups_per_hour_takes_a_positive_number_or_the_default() {
        for (value, limit) in [
            (Some("2000"), 2000),
            (Some(" 50\n"), 50),
            (None, DEFAULT_SIGNUPS_PER_HOUR),
            (Some("0"), DEFAULT_SIGNUPS_PER_HOUR),
            (Some("-1"), DEFAULT_SIGNUPS_PER_HOUR),
            (Some("lots"), DEFAULT_SIGNUPS_PER_HOUR),
        ] {
            assert_eq!(signups_per_hour_from(value), limit, "{value:?}");
        }
    }
}
