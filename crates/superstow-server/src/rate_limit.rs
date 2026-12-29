//! Tiny in-memory fixed-window rate limiter, keyed by IP (or any key).
//!
//! Used by `auth/login-params` which exposes a per-account oracle if not
//! rate-limited. Login-failure tracking is separate (persisted in the
//! `auth_failures` table, queried per-account).

use std::collections::HashMap;
use std::hash::Hash;
use std::net::IpAddr;
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// When the map grows beyond this threshold, the next `check` opportunistically
/// evicts entries whose window has expired. Bounds memory under a flood of
/// unique source IPs.
const PRUNE_THRESHOLD: usize = 10_000;

/// A limiter keyed by source IP: the common case.
pub type IpRateLimiter = RateLimiter<IpAddr>;

#[derive(Debug)]
pub struct RateLimiter<K> {
    inner: Mutex<HashMap<K, Window>>,
    max_per_window: u64,
    window: Duration,
}

#[derive(Debug)]
struct Window {
    started: Instant,
    count: u64,
}

/// Where a key stands after [`RateLimiter::try_spend`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Spent {
    /// Taken in this window, this time included.
    pub total: u64,
    /// Until the window ends.
    pub left: Duration,
}

impl<K: Hash + Eq> RateLimiter<K> {
    pub fn new(max_per_window: u64, window: Duration) -> Self {
        Self {
            inner: Mutex::new(HashMap::new()),
            max_per_window,
            window,
        }
    }

    /// Returns `true` when the request is allowed, `false` when over budget.
    /// Fixed-window: bursts at the boundary are accepted by design — the
    /// cost of full sliding-window accuracy isn't worth it at the rates we
    /// gate on (20/min).
    pub fn check(&self, key: K) -> bool {
        self.try_acquire(key).is_ok()
    }

    /// As [`check`](Self::check), with a refusal carrying the time left in the
    /// key's window, so the caller can say when to try again.
    pub fn try_acquire(&self, key: K) -> Result<(), Duration> {
        self.try_spend(key, 1).map(|_| ())
    }

    /// As [`try_acquire`](Self::try_acquire), taking `cost` of the budget at
    /// once: all of it, or none when it does not fit.
    pub fn try_spend(&self, key: K, cost: u64) -> Result<Spent, Duration> {
        let now = Instant::now();
        let mut map = self.inner.lock().expect("rate limiter mutex poisoned");

        // Opportunistic eviction: when the table grows past the threshold,
        // drop entries whose window has already expired. Amortised O(1) per
        // check; only iterates the full map under a flood, not at steady state.
        if map.len() > PRUNE_THRESHOLD {
            map.retain(|_, w| now.duration_since(w.started) < self.window);
        }

        let entry = map.entry(key).or_insert(Window {
            started: now,
            count: 0,
        });
        if now.duration_since(entry.started) >= self.window {
            entry.started = now;
            entry.count = 0;
        }
        // Only what is let through counts, so a refund always frees a slot.
        let left = self
            .window
            .saturating_sub(now.duration_since(entry.started));
        let total = entry.count.saturating_add(cost);
        if total <= self.max_per_window {
            entry.count = total;
            Ok(Spent { total, left })
        } else {
            Err(left)
        }
    }

    /// Give back a slot [`try_acquire`](Self::try_acquire) took, for work that
    /// came to nothing.
    pub fn refund(&self, key: &K) {
        self.refund_spent(key, 1);
    }

    /// Give back a `cost` [`try_spend`](Self::try_spend) took.
    pub fn refund_spent(&self, key: &K, cost: u64) {
        let mut map = self.inner.lock().expect("rate limiter mutex poisoned");
        if let Some(entry) = map.get_mut(key) {
            entry.count = entry.count.saturating_sub(cost);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::{IpAddr, Ipv4Addr};

    fn ip(last: u8) -> IpAddr {
        IpAddr::V4(Ipv4Addr::new(127, 0, 0, last))
    }

    #[test]
    fn allows_within_budget() {
        let limiter = IpRateLimiter::new(3, Duration::from_secs(60));
        for _ in 0..3 {
            assert!(limiter.check(ip(1)));
        }
        assert!(!limiter.check(ip(1)));
    }

    #[test]
    fn a_refusal_says_how_long_is_left_in_the_window() {
        let limiter = IpRateLimiter::new(1, Duration::from_secs(60));
        assert_eq!(limiter.try_acquire(ip(1)), Ok(()));
        let wait = limiter.try_acquire(ip(1)).expect_err("over budget");
        assert!(
            wait <= Duration::from_secs(60) && wait > Duration::from_secs(59),
            "{wait:?}"
        );
        // `check` is the same budget.
        assert!(!limiter.check(ip(1)));
    }

    #[test]
    fn isolates_by_ip() {
        let limiter = IpRateLimiter::new(1, Duration::from_secs(60));
        assert!(limiter.check(ip(1)));
        assert!(!limiter.check(ip(1)));
        // Different IP starts fresh.
        assert!(limiter.check(ip(2)));
    }
}
