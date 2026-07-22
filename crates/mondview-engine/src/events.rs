//! Transport-agnostic event emission.
//!
//! The engine persists events durably (in the write transaction) and then hands
//! the live fan-out to an injected [`EventSink`]. This mirrors the proven
//! callback pattern in `mondview-mcp` (an `Fn(account_id, payload)` bound to the
//! server's in-process `EventBus` at the composition root), but as a trait so
//! the server, MCP, and a future desktop emitter can each provide their own.
//!
//! The engine emits the same JSON payload it persisted, so a reconnecting WS
//! client replaying from the durable ring sees byte-identical events. The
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
/// `mondview_mcp::EventPublisher` shape so the composition roots can keep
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
    ) -> crate::EngineResult<Vec<mondview_db::events::EventRow>> {
        Ok(mondview_db::events::drain_since(&self.db, account_id, since_event_id).await?)
    }
}
