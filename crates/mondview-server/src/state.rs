//! Shared application state. Cloned cheaply into every handler via Axum's
//! `State<AppState>` extractor.

use std::sync::Arc;
use std::time::Duration;

use mondview_db::DbPool;
use mondview_engine::{Engine, FnEventSink};

use crate::event_bus::EventBus;
use crate::rate_limit::IpRateLimiter;

/// Build an [`Engine`] whose live event fan-out is bound to `event_bus`, so a
/// write committed through the engine reaches the same subscribers the WS layer
/// serves. `EventBus::publish` and `EventSink::emit` share the
/// `(&str, Arc<String>)` shape, so the sink is a one-line forward.
fn engine_for(db: DbPool, event_bus: &Arc<EventBus>) -> Engine {
    let bus = event_bus.clone();
    let sink = Arc::new(FnEventSink(
        move |account_id: &str, payload: Arc<String>| bus.publish(account_id, payload),
    ));
    Engine::new(db, sink)
}

#[derive(Clone)]
pub struct AppState {
    pub db: DbPool,
    pub event_bus: Arc<EventBus>,
    /// Transport-agnostic domain layer. Handlers call into it and translate
    /// [`mondview_engine::EngineError`] to [`crate::error::ApiError`] via `?`.
    pub engine: Engine,
    pub login_params_limiter: Arc<IpRateLimiter>,
    /// Caps login attempts per source IP regardless of which account_id is
    /// targeted. Prevents account-id enumeration via the response oracle
    /// and bounds brute force from a single source.
    pub login_limiter: Arc<IpRateLimiter>,
    /// Number of failed logins (per submitted account_id) within
    /// `login_failure_window` that triggers the 429 response.
    pub login_failure_threshold: u32,
    pub login_failure_window: Duration,
    /// How often the WS handler sends Ping frames. Override in tests to
    /// run the heartbeat cycle without wall-clock delays.
    pub ws_ping_interval: Duration,
}

impl AppState {
    pub fn new(db: DbPool) -> Self {
        let event_bus = Arc::new(EventBus::new());
        let engine = engine_for(db.clone(), &event_bus);
        Self {
            db,
            event_bus,
            engine,
            login_params_limiter: Arc::new(IpRateLimiter::new(20, Duration::from_secs(60))),
            login_limiter: Arc::new(IpRateLimiter::new(20, Duration::from_secs(60))),
            login_failure_threshold: 5,
            login_failure_window: Duration::from_secs(60 * 60),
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
            db,
            event_bus,
            engine,
            login_params_limiter: Arc::new(IpRateLimiter::new(10_000, Duration::from_secs(60))),
            login_limiter: Arc::new(IpRateLimiter::new(10_000, Duration::from_secs(60))),
            login_failure_threshold: 5,
            login_failure_window: Duration::from_secs(60 * 60),
            ws_ping_interval: Duration::from_secs(30),
        }
    }
}
