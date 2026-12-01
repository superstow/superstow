//! Which sessions have the app open and in front of the person.
//!
//! The app's realtime connection says, after its hello and whenever the page
//! is shown or hidden, whether it is visible. A session with a visible
//! connection is not sent notifications: the person is looking at the app,
//! and its own notices tell them. Held in memory only, never stored or
//! logged, and gone with the connection.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

#[derive(Debug, Default)]
pub struct Presence {
    /// Visible connections per session id.
    visible: Mutex<HashMap<String, usize>>,
}

impl Presence {
    pub fn new() -> Self {
        Self::default()
    }

    /// Whether the session has a connection that says it is visible.
    pub fn is_visible(&self, session_id: &str) -> bool {
        self.visible
            .lock()
            .expect("presence lock")
            .contains_key(session_id)
    }

    /// Track one connection of `session_id`, hidden until it says otherwise.
    pub fn connection(self: &Arc<Self>, session_id: &str) -> PresenceGuard {
        PresenceGuard {
            presence: self.clone(),
            session_id: session_id.to_string(),
            visible: false,
        }
    }

    fn change(&self, session_id: &str, up: bool) {
        let mut visible = self.visible.lock().expect("presence lock");
        if up {
            *visible.entry(session_id.to_string()).or_insert(0) += 1;
        } else if let Some(n) = visible.get_mut(session_id) {
            *n -= 1;
            if *n == 0 {
                visible.remove(session_id);
            }
        }
    }
}

/// One connection's say in [`Presence`]. Dropping it (the connection closed)
/// takes back whatever it said.
#[derive(Debug)]
pub struct PresenceGuard {
    presence: Arc<Presence>,
    session_id: String,
    visible: bool,
}

impl PresenceGuard {
    /// The connection says it is visible, or not.
    pub fn set(&mut self, visible: bool) {
        if visible != self.visible {
            self.visible = visible;
            self.presence.change(&self.session_id, visible);
        }
    }
}

impl Drop for PresenceGuard {
    fn drop(&mut self) {
        self.set(false);
    }
}
