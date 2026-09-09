//! Failed-auth tracking for the rate limiter. Append-only. The login
//! handler queries `count_recent` and returns 429 once the threshold is
//! exceeded.

use serde::{Deserialize, Serialize};
use sqlx::FromRow;

use crate::error::DbError;
use crate::pool::DbPool;

#[derive(Debug, Clone, FromRow, Serialize, Deserialize)]
pub struct AuthFailureRow {
    pub id: i64,
    pub account_id: Option<String>,
    pub pairing_id: Option<String>,
    pub ip_hash: Option<String>,
    pub failed_at: String,
}

pub async fn insert(
    pool: &DbPool,
    account_id: Option<&str>,
    pairing_id: Option<&str>,
    ip_hash: Option<&str>,
    failed_at: &str,
) -> Result<(), DbError> {
    sqlx::query(
        "INSERT INTO auth_failures (account_id, pairing_id, ip_hash, failed_at) \
         VALUES (?, ?, ?, ?)",
    )
    .bind(account_id)
    .bind(pairing_id)
    .bind(ip_hash)
    .bind(failed_at)
    .execute(pool)
    .await?;
    Ok(())
}

/// Drop failure rows older than `before` (ISO 8601). Used by the
/// operator's periodic cleanup job — the rate limiter only ever queries
/// recent rows, so anything older is dead weight.
pub async fn prune_older_than(pool: &DbPool, before: &str) -> Result<u64, DbError> {
    let result = sqlx::query("DELETE FROM auth_failures WHERE failed_at < ?")
        .bind(before)
        .execute(pool)
        .await?;
    Ok(result.rows_affected())
}

/// Count failures for `account_id` with `failed_at >= since`.
pub async fn count_recent_for_account(
    pool: &DbPool,
    account_id: &str,
    since: &str,
) -> Result<i64, DbError> {
    let row: (i64,) = sqlx::query_as(
        "SELECT COUNT(*) FROM auth_failures WHERE account_id = ? AND failed_at >= ?",
    )
    .bind(account_id)
    .bind(since)
    .fetch_one(pool)
    .await?;
    Ok(row.0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pool::test_pool;

    #[tokio::test]
    async fn insert_and_count() {
        let pool = test_pool().await;
        insert(
            &pool,
            Some("ACRN-X"),
            None,
            Some("h1"),
            "2026-05-23T00:00:00Z",
        )
        .await
        .unwrap();
        insert(
            &pool,
            Some("ACRN-X"),
            None,
            Some("h2"),
            "2026-05-23T00:30:00Z",
        )
        .await
        .unwrap();
        insert(&pool, Some("ACRN-Y"), None, None, "2026-05-23T00:30:00Z")
            .await
            .unwrap();

        let count = count_recent_for_account(&pool, "ACRN-X", "2026-05-23T00:00:00Z")
            .await
            .unwrap();
        assert_eq!(count, 2);

        let later = count_recent_for_account(&pool, "ACRN-X", "2026-05-23T00:30:01Z")
            .await
            .unwrap();
        assert_eq!(later, 0);
    }

    #[tokio::test]
    async fn prune_older_than_removes_stale_rows() {
        let pool = test_pool().await;
        insert(&pool, Some("ACRN-Z"), None, None, "2026-01-01T00:00:00Z")
            .await
            .unwrap();
        insert(&pool, Some("ACRN-Z"), None, None, "2026-05-23T00:00:00Z")
            .await
            .unwrap();
        insert(&pool, Some("ACRN-Z"), None, None, "2026-05-23T12:00:00Z")
            .await
            .unwrap();

        let removed = prune_older_than(&pool, "2026-05-23T00:00:01Z")
            .await
            .unwrap();
        assert_eq!(removed, 2);
        let remaining = count_recent_for_account(&pool, "ACRN-Z", "2026-01-01T00:00:00Z")
            .await
            .unwrap();
        assert_eq!(remaining, 1);
    }
}
