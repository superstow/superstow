//! Per-account broadcast channel for WebSocket live event delivery.
//!
//! `EventBus` holds one `tokio::sync::broadcast` sender per account. WS
//! handlers subscribe before draining the DB ring-buffer to eliminate the
//! race between drain and live events.
//!
//! A channel outlives its last subscriber until the next [`EventBus::sweep`],
//! which the server runs on a timer, so memory follows the accounts connected
//! lately rather than every account ever seen.

use std::sync::Arc;

use dashmap::DashMap;
use tokio::sync::broadcast;

const CHANNEL_CAPACITY: usize = 256;

/// What an account's sockets are told.
#[derive(Debug, Clone)]
pub enum BusMessage {
    /// An event to deliver.
    Event(Arc<String>),
    /// Some of the account's sessions have ended: each socket is to check its
    /// own. On the same channel as events, so nothing published after a
    /// session ended can reach its socket first.
    SessionsEnded,
}

#[derive(Default)]
pub struct EventBus {
    channels: DashMap<String, broadcast::Sender<BusMessage>>,
}

impl EventBus {
    pub fn new() -> Self {
        Self::default()
    }

    /// Subscribe to live events for `account_id`. Call this *before* draining
    /// the DB ring-buffer so no events are missed in the gap.
    pub fn subscribe(&self, account_id: &str) -> broadcast::Receiver<BusMessage> {
        self.channels
            .entry(account_id.to_string())
            .or_insert_with(|| broadcast::channel(CHANNEL_CAPACITY).0)
            .subscribe()
    }

    /// Broadcast `payload` to all current subscribers for `account_id`.
    /// If there are no subscribers the payload is silently dropped.
    pub fn publish(&self, account_id: &str, payload: Arc<String>) {
        self.send(account_id, BusMessage::Event(payload));
    }

    /// Have every socket of `account_id` check that its session is still there.
    pub fn sessions_ended(&self, account_id: &str) {
        self.send(account_id, BusMessage::SessionsEnded);
    }

    fn send(&self, account_id: &str, message: BusMessage) {
        if let Some(tx) = self.channels.get(account_id) {
            let _ = tx.send(message);
        }
    }

    /// Drop the channels nobody listens to, and say how many.
    ///
    /// A subscriber cannot be left on a dropped channel: `subscribe` looks up
    /// the channel and joins it under the map's lock for that key, and
    /// `retain` holds the same lock while it checks and removes.
    pub fn sweep(&self) -> usize {
        let mut dropped = 0;
        self.channels.retain(|_, tx| {
            let listening = tx.receiver_count() > 0;
            dropped += usize::from(!listening);
            listening
        });
        dropped
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_sweep_frees_only_channels_nobody_listens_to() {
        let bus = EventBus::new();
        let mut open = bus.subscribe("open");
        drop(bus.subscribe("gone"));

        assert_eq!(bus.sweep(), 1);
        assert_eq!(bus.sweep(), 0);

        // Someone already listening, and someone who comes back, both hear.
        let mut back = bus.subscribe("gone");
        for (account, rx) in [("open", &mut open), ("gone", &mut back)] {
            bus.publish(account, Arc::new(account.to_string()));
            let heard = rx.try_recv().unwrap();
            assert!(matches!(heard, BusMessage::Event(payload) if *payload == account));
        }
    }

    /// Joining while a sweep runs must never leave a subscriber on a channel
    /// the bus has forgotten.
    #[test]
    fn a_subscriber_joining_during_a_sweep_still_hears_events() {
        const JOINS: usize = 20_000;
        let bus = EventBus::new();
        std::thread::scope(|s| {
            let joiner = s.spawn(|| {
                for _ in 0..JOINS {
                    let mut rx = bus.subscribe("acct");
                    bus.publish("acct", Arc::new(String::new()));
                    rx.try_recv().expect("an event after joining");
                }
            });
            while !joiner.is_finished() {
                bus.sweep();
            }
        });
    }
}
