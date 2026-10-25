//! Transport-agnostic event emission.
//!
//! The engine persists events durably (in the write transaction) and then hands
//! the live fan-out to an injected [`EventSink`]. This mirrors the proven
//! callback pattern in `remstow-mcp` (an `Fn(account_id, payload)` bound to the
//! server's in-process `EventBus` at the composition root), but as a trait so
//! the server, MCP, and a future desktop emitter can each provide their own.
//!
//! The engine emits the JSON payload it persisted plus its `event_id`, and a
//! replay adds the same field from the row, so a reconnecting WS client sees the
//! same event either way and can resume from the newest id it saw. The
//! `origin`/client-id echo-suppression tag lives inside the payload; stripping
//! it before delivery stays a transport concern.

use std::sync::Arc;

/// Live fan-out of a per-account event payload. Implementations must be cheap
/// and non-blocking (a no-op when nobody is connected is expected).
pub trait EventSink: Send + Sync {
    fn emit(&self, account_id: &str, payload: Arc<String>);
}

/// An [`EventSink`] that drops every event. Useful in tests and any context
/// with no live subscribers.
pub struct NullEventSink;

impl EventSink for NullEventSink {
    fn emit(&self, _account_id: &str, _payload: Arc<String>) {}
}

/// Adapts a plain closure into an [`EventSink`], matching the existing
/// `remstow_mcp::EventPublisher` shape so the composition roots can keep
/// binding to `EventBus::publish` with a one-line wrapper.
pub struct FnEventSink<F>(pub F)
where
    F: Fn(&str, Arc<String>) + Send + Sync;

impl<F> EventSink for FnEventSink<F>
where
    F: Fn(&str, Arc<String>) + Send + Sync,
{
    fn emit(&self, account_id: &str, payload: Arc<String>) {
        (self.0)(account_id, payload)
    }
}

/// `payload` with the ring's `event_id` added, for delivery. A payload that is
/// not a JSON object has nowhere to put it and goes out unchanged.
pub fn with_event_id(payload: &str, event_id: i64) -> String {
    match serde_json::from_str::<serde_json::Value>(payload) {
        Ok(serde_json::Value::Object(mut map)) => {
            map.insert("event_id".into(), event_id.into());
            serde_json::Value::Object(map).to_string()
        }
        _ => payload.to_owned(),
    }
}

impl crate::Engine {
    /// Replay durable events for an account, newer than `since_event_id`.
    ///
    /// The read half of the ring the engine writes to: a reconnecting client
    /// asks for what it missed. Payloads come back exactly as persisted, so a
    /// replayed event is byte-identical to the one a live subscriber saw.
    /// Stripping the `origin` echo-suppression tag before delivery stays a
    /// transport concern.
    pub async fn replay_events(
        &self,
        account_id: &str,
        since_event_id: i64,
    ) -> crate::EngineResult<Vec<remstow_db::events::EventRow>> {
        Ok(remstow_db::events::drain_since(&self.db, account_id, since_event_id).await?)
    }

    /// The newest event id the ring holds for this account, or 0.
    pub async fn latest_event_id(&self, account_id: &str) -> crate::EngineResult<i64> {
        Ok(remstow_db::events::latest_id(&self.db, account_id).await?)
    }

    /// Whether the ring still holds `event_id` for this account.
    ///
    /// A client resuming from the newest event it saw can trust a replay only
    /// if that event is still here: the ring prunes oldest first, so anything
    /// after a kept event is kept too. A missing one means events were pruned
    /// past it (or the database is not the one the client last spoke to).
    pub async fn has_event(&self, account_id: &str, event_id: i64) -> crate::EngineResult<bool> {
        Ok(remstow_db::events::exists(&self.db, account_id, event_id).await?)
    }
}
