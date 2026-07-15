//! `mondview-engine` — the transport-agnostic domain layer.
//!
//! All vault business logic (validation, op-row construction, snapshot
//! materialisation, multi-write orchestration, event emission) lives here, over
//! `mondview-db`. The HTTP server and the MCP server are thin adapters that
//! translate their transport into engine calls; a future desktop IPC adapter
//! will reuse the same engine.
//!
//! The engine is **ciphertext-shaped**: it never encrypts. Callers hand it
//! already-sealed blobs (the web client seals in the browser; the MCP server
//! seals server-side because it holds the content key). This keeps one engine
//! serving both callers while staying zero-knowledge-shaped.

use std::sync::Arc;

use mondview_db::DbPool;

pub mod error;
pub mod events;
pub mod input;
pub mod ops;
pub mod validation;

pub use error::{EngineError, EngineResult};
pub use events::{EventSink, FnEventSink, NullEventSink};
pub use input::{
    InitialSnapshotInput, NoteCreateInput, NoteMetadataPatchInput, NotePatchInput,
    PatchSnapshotInput,
};
pub use ops::{build_op_rows, OpInput, OpProvenance};

/// How many events per account the durable ring buffer retains for WS replay.
pub const EVENT_RING_CAPACITY: i64 = 1000;

/// The domain engine. Cheap to clone (all fields are handles). Account scope is
/// a per-call parameter, not per-instance, so one `Engine` serves every account.
#[derive(Clone)]
pub struct Engine {
    db: DbPool,
    sink: Arc<dyn EventSink>,
}

impl Engine {
    pub fn new(db: DbPool, sink: Arc<dyn EventSink>) -> Self {
        Self { db, sink }
    }

    /// Construct an engine with no live event fan-out (durable persistence
    /// still happens). For tests and contexts with no subscribers.
    pub fn without_sink(db: DbPool) -> Self {
        Self {
            db,
            sink: Arc::new(NullEventSink),
        }
    }

    /// The underlying pool, for reads the engine hasn't yet wrapped.
    pub fn db(&self) -> &DbPool {
        &self.db
    }

    /// Persist an event to the durable ring (for WS replay) and fan it out live.
    /// Persistence is best-effort-pruned afterwards. Call this **after** the
    /// domain write has committed, so only committed state is broadcast.
    pub async fn persist_and_emit(
        &self,
        account_id: &str,
        event_type: &str,
        payload: &serde_json::Value,
        at: &str,
    ) -> EngineResult<()> {
        let serialized = serde_json::to_string(payload)?;
        mondview_db::events::insert(&self.db, account_id, event_type, &serialized, at).await?;
        // Best-effort prune; never fails the caller's operation.
        let _ = mondview_db::events::prune(&self.db, account_id, EVENT_RING_CAPACITY).await;
        self.sink.emit(account_id, Arc::new(serialized));
        Ok(())
    }
}
