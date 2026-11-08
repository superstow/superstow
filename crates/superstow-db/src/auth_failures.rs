//! Failed-auth tracking for the per-account lockout. Every passphrase
//! attempt reserves a row first (`reserve_attempt`), which is refused once
//! the account is at its limit; a right passphrase deletes its row again.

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

/// Count one passphrase attempt against `account_id`, unless its budget
/// already has `limit` failures with `failed_at >= since`. A guess made from a
/// signed-in session (`session_id`) spends that session's budget; one with no
/// session spends the account's. The two never mix. The count and the insert
/// are one statement, so concurrent attempts cannot all read the same count
/// before any of them is written. Returns the new row's id, or `None` when the
/// budget is spent (nothing is written then).
pub async fn reserve_attempt(
    pool: &DbPool,
    account_id: &str,
    session_id: Option<&str>,
    failed_at: &str,
    since: &str,
    limit: i64,
) -> Result<Option<i64>, DbError> {
    let id = sqlx::query_scalar(
        "INSERT INTO auth_failures (account_id, pairing_id, ip_hash, failed_at, session_id) \
         SELECT ?1, NULL, NULL, ?2, ?5 \
         WHERE (SELECT COUNT(*) FROM auth_failures \
                WHERE account_id = ?1 AND session_id IS ?5 AND failed_at >= ?3) < ?4 \
         RETURNING id",
    )
    .bind(account_id)
    .bind(failed_at)
    .bind(since)
    .bind(limit)
    .bind(session_id)
    .fetch_optional(pool)
    .await?;
    Ok(id)
}

/// Remove one row by id: an attempt reserved by `reserve_attempt` whose
/// passphrase turned out to be right, so it is not a failure.
pub async fn delete(
    executor: impl sqlx::Executor<'_, Database = sqlx::Sqlite>,
    id: i64,
) -> Result<(), DbError> {
    sqlx::query("DELETE FROM auth_failures WHERE id = ?")
        .bind(id)
        .execute(executor)
        .await?;
    Ok(())
}

const PRUNE_BATCH_SQL: &str = "DELETE FROM auth_failures WHERE id IN \
     (SELECT id FROM auth_failures WHERE failed_at < ? ORDER BY failed_at LIMIT ?)";

/// Drop at most `limit` failure rows older than `before` (ISO 8601), and say
/// how many went. The lockout only ever reads recent rows, so anything older is
/// dead weight. Bounded so that after a flood no one statement holds the write
/// lock for long: the caller repeats it until fewer than `limit` go.
pub async fn prune_batch(pool: &DbPool, before: &str, limit: u32) -> Result<u64, DbError> {
    let result = sqlx::query(PRUNE_BATCH_SQL)
        .bind(before)
        .bind(limit)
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

    /// The sweep deletes by age alone; without an index on `failed_at` it
    /// scans the whole table while holding the write lock.
    #[tokio::test]
    async fn prune_uses_the_failed_at_index() {
        let pool = test_pool().await;
        let plan: Vec<(i64, i64, i64, String)> =
            sqlx::query_as(&format!("EXPLAIN QUERY PLAN {PRUNE_BATCH_SQL}"))
                .bind("2026-05-23T00:00:00Z")
                .bind(10)
                .fetch_all(&pool)
                .await
                .unwrap();
        let detail: Vec<_> = plan.iter().map(|r| r.3.as_str()).collect();
        assert!(
            detail
                .iter()
                .any(|d| d.contains("idx_auth_failures_failed_at")),
            "sweep does not use the failed_at index: {detail:?}"
        );
    }

    /// A guess made from a signed-in session spends that session's budget,
    /// not the account's: a full account budget does not refuse it, and its
    /// own failures do not lock the account for everyone else.
    #[tokio::test]
    async fn session_budget_is_separate_from_the_account_budget() {
        let pool = test_pool().await;
        let at = "2026-05-23T00:30:00Z";
        let since = "2026-05-23T00:00:00Z";
        for _ in 0..2 {
            assert!(reserve_attempt(&pool, "ACRN-S", None, at, since, 2)
                .await
                .unwrap()
                .is_some());
        }
        assert!(reserve_attempt(&pool, "ACRN-S", None, at, since, 2)
            .await
            .unwrap()
            .is_none());
        for _ in 0..2 {
            assert!(
                reserve_attempt(&pool, "ACRN-S", Some("sess-1"), at, since, 2)
                    .await
                    .unwrap()
                    .is_some()
            );
        }
        assert!(
            reserve_attempt(&pool, "ACRN-S", Some("sess-1"), at, since, 2)
                .await
                .unwrap()
                .is_none()
        );
        assert!(
            reserve_attempt(&pool, "ACRN-S", Some("sess-2"), at, since, 2)
                .await
                .unwrap()
                .is_some()
        );
    }

    /// After a flood the table can hold millions of rows. One statement
    /// deleting them all would hold the write lock past every other writer's
    /// busy timeout, so a batch deletes at most `limit` and the caller loops.
    #[tokio::test]
    async fn a_prune_batch_removes_at_most_its_limit_of_stale_rows() {
        let pool = test_pool().await;
        for at in ["2026-01-01T00:00:00Z"; 3]
            .into_iter()
            .chain(["2026-05-23T00:00:00Z", "2026-05-23T12:00:00Z"])
        {
            insert(&pool, Some("ACRN-Z"), None, None, at).await.unwrap();
        }
        let cutoff = "2026-05-23T00:00:01Z";
        assert_eq!(prune_batch(&pool, cutoff, 2).await.unwrap(), 2);
        assert_eq!(prune_batch(&pool, cutoff, 2).await.unwrap(), 2);
        assert_eq!(prune_batch(&pool, cutoff, 2).await.unwrap(), 0);
        let remaining = count_recent_for_account(&pool, "ACRN-Z", "2026-01-01T00:00:00Z")
            .await
            .unwrap();
        assert_eq!(remaining, 1);
    }
}
