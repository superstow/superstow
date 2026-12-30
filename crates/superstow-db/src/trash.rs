//! Trash retention sweep. Permanently deletes soft-deleted notes once they
//! are older than the configured cutoff.

use crate::error::DbError;
use crate::notes;
use crate::pool::DbPool;

/// Result of a retention sweep.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SweepResult {
    pub notes_purged: u64,
}

/// Permanently delete all notes whose `deleted_at` timestamp is older than
/// `before_when` (an ISO 8601 cutoff). FK cascades drop snapshots and ops for
/// purged notes, and a trigger drops their proposals.
pub async fn sweep(pool: &DbPool, before_when: &str) -> Result<SweepResult, DbError> {
    let notes_purged = notes::purge_expired(pool, before_when).await?;
    Ok(SweepResult { notes_purged })
}
