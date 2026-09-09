//! Per-account broadcast channel for WebSocket live event delivery.
//!
//! `EventBus` holds one `tokio::sync::broadcast` sender per account. WS
//! handlers subscribe before draining the DB ring-buffer to eliminate the
//! race between drain and live events.
//!
//! Channel entries are never removed after disconnect — acceptable for v1
//! where the per-process account count is bounded.
//! TODO: remove channels for accounts that have no active subscribers to
//! bound memory on long-running servers.

use std::sync::Arc;

use dashmap::DashMap;
use tokio::sync::broadcast;

const CHANNEL_CAPACITY: usize = 256;

#[derive(Default)]
pub struct EventBus {
    channels: DashMap<String, broadcast::Sender<Arc<String>>>,
}

impl EventBus {
    pub fn new() -> Self {
        Self::default()
    }

    /// Subscribe to live events for `account_id`. Call this *before* draining
    /// the DB ring-buffer so no events are missed in the gap.
    pub fn subscribe(&self, account_id: &str) -> broadcast::Receiver<Arc<String>> {
        self.channels
            .entry(account_id.to_string())
            .or_insert_with(|| broadcast::channel(CHANNEL_CAPACITY).0)
            .subscribe()
    }

    /// Broadcast `payload` to all current subscribers for `account_id`.
    /// If there are no subscribers the payload is silently dropped.
    pub fn publish(&self, account_id: &str, payload: Arc<String>) {
        if let Some(tx) = self.channels.get(account_id) {
            let _ = tx.send(payload);
        }
    }
}
