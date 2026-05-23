//! Shared application state. Cloned cheaply into every handler via Axum's
//! `State<AppState>` extractor.

use std::sync::Arc;
use std::time::Duration;

use mondview_db::DbPool;

use crate::event_bus::EventBus;
use crate::rate_limit::IpRateLimiter;

#[derive(Clone)]
pub struct AppState {
    pub db: DbPool,
    pub event_bus: Arc<EventBus>,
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
        Self {
            db,
            event_bus: Arc::new(EventBus::new()),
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
        Self {
            db,
            event_bus: Arc::new(EventBus::new()),
            login_params_limiter: Arc::new(IpRateLimiter::new(10_000, Duration::from_secs(60))),
            login_limiter: Arc::new(IpRateLimiter::new(10_000, Duration::from_secs(60))),
            login_failure_threshold: 5,
            login_failure_window: Duration::from_secs(60 * 60),
            ws_ping_interval: Duration::from_secs(30),
        }
    }
}
