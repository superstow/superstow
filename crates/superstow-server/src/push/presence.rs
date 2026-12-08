//! Which devices have the app open and in front of the person.
//!
//! The app's realtime connection says, after its hello and whenever the page
//! is shown, hidden, focused or left, whether it is visible (the person is
//! looking at it: shown and focused), and names the device's push
//! endpoint if it has one. A device with a visible connection is not sent
//! notifications: the person is looking at the app, and its own notices tell
//! them. Held in memory only, never stored or logged, and gone with the
//! connection.
//!
//! A device is known two ways, because the realtime connection signs in with
//! the session cookie and a subscription is saved with the tab's own bearer,
//! and the two can be different sessions (two tabs, or an unlock that has not
//! yet sent its subscription again): by session, and by the endpoint the
//! connection names, within its account.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use superstow_db::push_subscriptions::PushSubscriptionRow;

#[derive(Debug, Default)]
pub struct Presence {
    /// Visible connections per session id.
    sessions: Mutex<HashMap<String, usize>>,
    /// Visible connections per account and push endpoint.
    endpoints: Mutex<HashMap<(String, String), usize>>,
}

fn change<K: std::hash::Hash + Eq>(counts: &Mutex<HashMap<K, usize>>, key: K, up: bool) {
    let mut counts = counts.lock().expect("presence lock");
    if up {
        *counts.entry(key).or_insert(0) += 1;
    } else if let Some(n) = counts.get_mut(&key) {
        *n -= 1;
        if *n == 0 {
            counts.remove(&key);
        }
    }
}

impl Presence {
    pub fn new() -> Self {
        Self::default()
    }

    /// Whether the session has a connection that says it is visible.
    pub fn is_visible(&self, session_id: &str) -> bool {
        self.sessions
            .lock()
            .expect("presence lock")
            .contains_key(session_id)
    }

    /// Whether the device this subscription is for has the app in front: by
    /// its session, or by its endpoint within its account.
    pub fn is_looking(&self, subscription: &PushSubscriptionRow) -> bool {
        self.is_visible(&subscription.session_id)
            || self
                .endpoints
                .lock()
                .expect("presence lock")
                .contains_key(&(
                    subscription.account_id.clone(),
                    subscription.endpoint.clone(),
                ))
    }

    /// Track one connection of `session_id`, of `account_id`, hidden until it
    /// says otherwise.
    pub fn connection(self: &Arc<Self>, session_id: &str, account_id: &str) -> PresenceGuard {
        PresenceGuard {
            presence: self.clone(),
            session_id: session_id.to_string(),
            account_id: account_id.to_string(),
            said: None,
        }
    }
}

/// One connection's say in [`Presence`]. Dropping it (the connection closed)
/// takes back whatever it said.
#[derive(Debug)]
pub struct PresenceGuard {
    presence: Arc<Presence>,
    session_id: String,
    account_id: String,
    /// While visible: the endpoint it named, if any.
    said: Option<Option<String>>,
}

impl PresenceGuard {
    /// The connection says it is visible, or not, and which push endpoint is
    /// its device's (already in the form subscriptions are stored in).
    pub fn set(&mut self, visible: bool, endpoint: Option<String>) {
        self.withdraw();
        if visible {
            change(&self.presence.sessions, self.session_id.clone(), true);
            if let Some(endpoint) = &endpoint {
                change(
                    &self.presence.endpoints,
                    (self.account_id.clone(), endpoint.clone()),
                    true,
                );
            }
            self.said = Some(endpoint);
        }
    }

    fn withdraw(&mut self) {
        if let Some(endpoint) = self.said.take() {
            change(&self.presence.sessions, self.session_id.clone(), false);
            if let Some(endpoint) = endpoint {
                change(
                    &self.presence.endpoints,
                    (self.account_id.clone(), endpoint),
                    false,
                );
            }
        }
    }
}

impl Drop for PresenceGuard {
    fn drop(&mut self) {
        self.withdraw();
    }
}
