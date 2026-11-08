//! Ring-buffer for the WebSocket replay protocol. The WS handler calls
//! `drain_since(account_id, last_event_id)` on connect to fast-forward
//! a reconnecting client, then subscribes to live events. `prune` is
//! called periodically (or by the WS layer after a write burst) to keep
//! the table bounded — the spec is ~1000 rows per account.

use serde::{Deserialize, Serialize};
use sqlx::{Executor, FromRow};

use crate::error::DbError;
use crate::pool::DbPool;

#[derive(Debug, Clone, FromRow, Serialize, Deserialize)]
pub struct EventRow {
    pub event_id: i64,
    pub account_id: String,
    pub event_type: String,
    /// JSON payload — the exact wire shape pushed over WS.
    pub payload: String,
    pub created_at: String,
}

/// Insert a new event. Returns the autoincrement `event_id` so the WS
/// layer can include it in the broadcast frame.
pub async fn insert(
    executor: impl Executor<'_, Database = sqlx::Sqlite>,
    account_id: &str,
    event_type: &str,
    payload: &str,
    created_at: &str,
) -> Result<i64, DbError> {
    let result = sqlx::query(
        "INSERT INTO events (account_id, event_type, payload, created_at) \
         VALUES (?, ?, ?, ?)",
    )
    .bind(account_id)
    .bind(event_type)
    .bind(payload)
    .bind(created_at)
    .execute(executor)
    .await?;
    Ok(result.last_insert_rowid())
}

/// Return all events for `account_id` strictly newer than `since_event_id`,
/// ordered by `event_id` ascending so the client can apply in order.
pub async fn drain_since(
    pool: &DbPool,
    account_id: &str,
    since_event_id: i64,
) -> Result<Vec<EventRow>, DbError> {
    let rows = sqlx::query_as::<_, EventRow>(
        "SELECT * FROM events \
         WHERE account_id = ? AND event_id > ? \
         ORDER BY event_id ASC",
    )
    .bind(account_id)
    .bind(since_event_id)
    .fetch_all(pool)
    .await?;
    Ok(rows)
}

/// Whether `event_id` is still in `account_id`'s ring.
pub async fn exists(pool: &DbPool, account_id: &str, event_id: i64) -> Result<bool, DbError> {
    let row: Option<(i64,)> =
        sqlx::query_as("SELECT 1 FROM events WHERE account_id = ? AND event_id = ?")
            .bind(account_id)
            .bind(event_id)
            .fetch_optional(pool)
            .await?;
    Ok(row.is_some())
}

/// The newest event id in `account_id`'s ring, or 0 when it is empty.
pub async fn latest_id(pool: &DbPool, account_id: &str) -> Result<i64, DbError> {
    let row: (Option<i64>,) =
        sqlx::query_as("SELECT MAX(event_id) FROM events WHERE account_id = ?")
            .bind(account_id)
            .fetch_one(pool)
            .await?;
    Ok(row.0.unwrap_or(0))
}

/// Delete events older than the most recent `keep_n` rows per account.
/// Idempotent. Safe to call as often as needed; bounded by the ring-buffer
/// size, not by total table size.
pub async fn prune(pool: &DbPool, account_id: &str, keep_n: i64) -> Result<u64, DbError> {
    // Find the oldest event_id we want to keep, then delete everything below it.
    let cutoff: Option<(i64,)> = sqlx::query_as(
        "SELECT event_id FROM events \
         WHERE account_id = ? \
         ORDER BY event_id DESC \
         LIMIT 1 OFFSET ?",
    )
    .bind(account_id)
    .bind(keep_n)
    .fetch_optional(pool)
    .await?;

    let Some((cutoff_id,)) = cutoff else {
        return Ok(0); // Fewer than keep_n rows exist; nothing to prune.
    };

    let result = sqlx::query("DELETE FROM events WHERE account_id = ? AND event_id <= ?")
        .bind(account_id)
        .bind(cutoff_id)
        .execute(pool)
        .await?;
    Ok(result.rows_affected())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pool::test_pool;

    #[tokio::test]
    async fn insert_returns_event_id() {
        let pool = test_pool().await;
        let id = insert(
            &pool,
            "ACRN-EVT",
            "note.updated",
            "{}",
            "2026-05-23T00:00:00Z",
        )
        .await
        .unwrap();
        assert!(id > 0);
    }

    #[tokio::test]
    async fn drain_since_replay() {
        let pool = test_pool().await;
        let id1 = insert(&pool, "ACRN-DRN", "t", "{}", "2026-05-23T00:01:00Z")
            .await
            .unwrap();
        let _id2 = insert(&pool, "ACRN-DRN", "t", "{}", "2026-05-23T00:02:00Z")
            .await
            .unwrap();
        let id3 = insert(&pool, "ACRN-DRN", "t", "{}", "2026-05-23T00:03:00Z")
            .await
            .unwrap();

        // Replay everything after id1
        let rows = drain_since(&pool, "ACRN-DRN", id1).await.unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[1].event_id, id3);
    }

    #[tokio::test]
    async fn drain_filters_by_account() {
        let pool = test_pool().await;
        insert(&pool, "ACRN-A", "t", "{}", "2026-05-23T00:00:00Z")
            .await
            .unwrap();
        insert(&pool, "ACRN-B", "t", "{}", "2026-05-23T00:00:00Z")
            .await
            .unwrap();
        let rows = drain_since(&pool, "ACRN-A", 0).await.unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].account_id, "ACRN-A");
    }

    #[tokio::test]
    async fn prune_keeps_only_n() {
        let pool = test_pool().await;
        for i in 0..10 {
            insert(
                &pool,
                "ACRN-PR",
                "t",
                "{}",
                &format!("2026-05-23T00:00:{i:02}Z"),
            )
            .await
            .unwrap();
        }

        let removed = prune(&pool, "ACRN-PR", 4).await.unwrap();
        assert_eq!(removed, 6);

        let remaining = drain_since(&pool, "ACRN-PR", 0).await.unwrap();
        assert_eq!(remaining.len(), 4);
    }

    #[tokio::test]
    async fn exists_is_per_account_and_false_once_pruned() {
        let pool = test_pool().await;
        let first = insert(&pool, "ACRN-EX", "t", "{}", "2026-05-23T00:00:00Z")
            .await
            .unwrap();
        let last = insert(&pool, "ACRN-EX", "t", "{}", "2026-05-23T00:00:01Z")
            .await
            .unwrap();
        assert!(exists(&pool, "ACRN-EX", first).await.unwrap());
        assert!(!exists(&pool, "ACRN-OTHER", first).await.unwrap());
        prune(&pool, "ACRN-EX", 1).await.unwrap();
        assert!(!exists(&pool, "ACRN-EX", first).await.unwrap());
        assert!(exists(&pool, "ACRN-EX", last).await.unwrap());
    }

    #[tokio::test]
    async fn prune_below_threshold_is_noop() {
        let pool = test_pool().await;
        for i in 0..3 {
            insert(
                &pool,
                "ACRN-NO",
                "t",
                "{}",
                &format!("2026-05-23T00:00:{i:02}Z"),
            )
            .await
            .unwrap();
        }
        let removed = prune(&pool, "ACRN-NO", 10).await.unwrap();
        assert_eq!(removed, 0);
        assert_eq!(drain_since(&pool, "ACRN-NO", 0).await.unwrap().len(), 3);
    }
}
