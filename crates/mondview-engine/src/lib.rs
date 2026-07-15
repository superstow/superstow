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
use time::{format_description::well_known::Rfc3339, OffsetDateTime};

pub mod error;
pub mod events;
pub mod folder_settings;
pub mod folders;
pub mod input;
pub mod notes;
pub mod ops;
pub mod proposals;
pub mod validation;

pub use error::{EngineError, EngineResult};
pub use events::{EventSink, FnEventSink, NullEventSink};
pub use input::{
    InitialSnapshotInput, MaterializedSnapshotInput, NoteCreateInput, NoteMetadataPatchInput,
    NotePatchInput, PatchSnapshotInput, ProposalAcceptInput,
};
pub use ops::{build_op_rows, OpInput, OpProvenance};

/// How many events per account the durable ring buffer retains for WS replay.
pub const EVENT_RING_CAPACITY: i64 = 1000;

/// Current UTC time as an RFC 3339 string. All engine writes stamp a single
/// `now_iso()` per operation and thread it into every row and event they touch,
/// so timestamps stay internally consistent (and undo can reverse by matching
/// the shared `resolved_at`). Lexicographic order matches chronological order.
pub(crate) fn now_iso() -> String {
    OffsetDateTime::now_utc()
        .format(&Rfc3339)
        .expect("Rfc3339 formatting is infallible")
}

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

    /// Begin a write transaction. Domain writes run on `&mut *tx`; the durable
    /// `events::insert` for any emitted event goes in the **same** transaction,
    /// so a WS-replay client and a live subscriber only ever see committed
    /// state. Thin wrapper over [`mondview_db::begin`] so every method reads
    /// uniformly.
    async fn begin(&self) -> EngineResult<sqlx::Transaction<'static, sqlx::Sqlite>> {
        Ok(mondview_db::begin(&self.db).await?)
    }

    /// Live event fan-out. Call this **after** `tx.commit()` — `payload` must be
    /// the exact string already `events::insert`ed inside the transaction, so a
    /// live subscriber and a reconnecting replay client see byte-identical
    /// bytes. The best-effort ring-buffer prune happens here too: a prune
    /// failure must never fail the caller's already-committed write.
    async fn emit_committed(&self, account_id: &str, payload: String) {
        let _ = mondview_db::events::prune(&self.db, account_id, EVENT_RING_CAPACITY).await;
        self.sink.emit(account_id, Arc::new(payload));
    }
}
