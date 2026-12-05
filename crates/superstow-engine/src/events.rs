//! Transport-agnostic event emission.
//!
//! The engine persists events durably (in the write transaction) and then hands
//! the live fan-out to an injected [`EventSink`], which the server binds to
//! its in-process `EventBus` at the composition root.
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

/// Adapts a plain closure into an [`EventSink`], so the composition root can
/// bind to `EventBus::publish` with a one-line wrapper.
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
    stamp(payload, event_id, false)
}

/// `payload` as the ring replays it at connect: with its `event_id`, as a
/// live event carries, and marked `"replayed": true`, since it was sent from
/// the ring and not as it happened. A client that connected from the start
/// reads such events as history it is catching up on, and does not announce
/// them as new. A payload that is not a JSON object goes out unchanged.
pub fn replayed_with_event_id(payload: &str, event_id: i64) -> String {
    stamp(payload, event_id, true)
}

fn stamp(payload: &str, event_id: i64, replayed: bool) -> String {
    match serde_json::from_str::<serde_json::Value>(payload) {
        Ok(serde_json::Value::Object(mut map)) => {
            map.insert("event_id".into(), event_id.into());
            if replayed {
                map.insert("replayed".into(), true.into());
            }
            serde_json::Value::Object(map).to_string()
        }
        _ => payload.to_owned(),
    }
}

/// The events one write recorded in its transaction, each with the ring id its
/// insert returned, in the order they are to be sent once it commits (see
/// `Engine::commit_and_emit`).
#[derive(Debug, Default)]
pub(crate) struct EventBatch(Vec<(i64, String)>);

impl EventBatch {
    /// Record `payload` as an event of `event_type` in the write's
    /// transaction, and queue it to be sent after the commit.
    pub(crate) async fn record(
        &mut self,
        conn: &mut sqlx::SqliteConnection,
        account_id: &str,
        event_type: &str,
        payload: String,
        now: &str,
    ) -> crate::EngineResult<()> {
        let event_id =
            superstow_db::events::insert(conn, account_id, event_type, &payload, now).await?;
        self.0.push((event_id, payload));
        Ok(())
    }

    /// Queue the events another batch recorded, after these.
    pub(crate) fn append(&mut self, other: EventBatch) {
        self.0.extend(other.0);
    }

    pub(crate) fn into_inner(self) -> Vec<(i64, String)> {
        self.0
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
    ) -> crate::EngineResult<Vec<superstow_db::events::EventRow>> {
        Ok(superstow_db::events::drain_since(&self.db, account_id, since_event_id).await?)
    }

    /// The newest event id the ring holds for this account, or 0.
    pub async fn latest_event_id(&self, account_id: &str) -> crate::EngineResult<i64> {
        Ok(superstow_db::events::latest_id(&self.db, account_id).await?)
    }

    /// Whether the ring still holds `event_id` for this account.
    ///
    /// A client resuming from the newest event it saw can trust a replay only
    /// if that event is still here: the ring prunes oldest first, so anything
    /// after a kept event is kept too. A missing one means events were pruned
    /// past it (or the database is not the one the client last spoke to).
    pub async fn has_event(&self, account_id: &str, event_id: i64) -> crate::EngineResult<bool> {
        Ok(superstow_db::events::exists(&self.db, account_id, event_id).await?)
    }
}
