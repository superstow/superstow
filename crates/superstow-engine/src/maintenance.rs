//! Deployment maintenance — liveness and the trash retention sweep.
//!
//! The two operations here are **not account-scoped**, unlike everything else
//! on the engine. That is deliberate, not an oversight: a liveness probe has no
//! caller identity, and the sweep is a global background job that purges
//! expired tombstones across every account. They live on the engine anyway so
//! adapters never need a database handle of their own — which is what lets the
//! engine be the single path to storage.
//!
//! Policy stays with the caller: the composition root owns the retention window
//! and the schedule, and passes a computed cutoff.

use superstow_db::trash::{self, SweepResult};

use crate::error::EngineResult;
use crate::Engine;

impl Engine {
    /// Whether the database answers. `false` rather than an error: a health
    /// endpoint reports liveness, it does not fail the request.
    pub async fn ping(&self) -> bool {
        superstow_db::ping(&self.db).await
    }

    /// Permanently purge notes and declared folders trashed before `cutoff`
    /// (an ISO 8601 timestamp), across all accounts, in one transaction.
    /// Cascades drop the purged notes' snapshots and ops.
    ///
    /// The caller owns the retention policy and decides when to run this.
    pub async fn sweep_trash(&self, cutoff: &str) -> EngineResult<SweepResult> {
        Ok(trash::sweep(&self.db, cutoff).await?)
    }
}
