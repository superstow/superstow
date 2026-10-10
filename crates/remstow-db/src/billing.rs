//! Paid time, payments and storage use.
//!
//! An account is on the paid plan while `accounts.paid_through_at` is in the
//! future. Payments extend it; a full refund takes the time back. What an
//! account stores is the sum of the sealed bytes it holds.

use serde::{Deserialize, Serialize};
use sqlx::{Executor, FromRow, Sqlite};

use crate::error::DbError;
use crate::pool::DbPool;

#[derive(Debug, Clone, FromRow, Serialize, Deserialize)]
pub struct PaymentRow {
    pub payment_id: String,
    pub account_id: String,
    pub provider: String,
    pub provider_order_id: String,
    pub months: i64,
    pub amount_cents: i64,
    pub currency: String,
    pub status: String,
    pub created_at: String,
    pub refunded_at: Option<String>,
}

/// Insert a payment; `false` if this order was recorded already.
pub async fn insert_payment(
    executor: impl Executor<'_, Database = Sqlite>,
    row: &PaymentRow,
) -> Result<bool, DbError> {
    let result = sqlx::query(
        "INSERT INTO payments (payment_id, account_id, provider, provider_order_id, months, \
         amount_cents, currency, status, created_at, refunded_at) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) \
         ON CONFLICT (provider, provider_order_id) DO NOTHING",
    )
    .bind(&row.payment_id)
    .bind(&row.account_id)
    .bind(&row.provider)
    .bind(&row.provider_order_id)
    .bind(row.months)
    .bind(row.amount_cents)
    .bind(&row.currency)
    .bind(&row.status)
    .bind(&row.created_at)
    .bind(&row.refunded_at)
    .execute(executor)
    .await?;
    Ok(result.rows_affected() > 0)
}

/// Mark a payment refunded, once. Returns it if this call changed it.
pub async fn mark_refunded(
    executor: impl Executor<'_, Database = Sqlite>,
    provider: &str,
    provider_order_id: &str,
    now: &str,
) -> Result<Option<PaymentRow>, DbError> {
    Ok(sqlx::query_as::<_, PaymentRow>(
        "UPDATE payments SET status = 'refunded', refunded_at = ? \
         WHERE provider = ? AND provider_order_id = ? AND status = 'paid' \
         RETURNING *",
    )
    .bind(now)
    .bind(provider)
    .bind(provider_order_id)
    .fetch_optional(executor)
    .await?)
}

pub async fn list_payments(pool: &DbPool, account_id: &str) -> Result<Vec<PaymentRow>, DbError> {
    Ok(sqlx::query_as::<_, PaymentRow>(
        "SELECT * FROM payments WHERE account_id = ? ORDER BY created_at DESC",
    )
    .bind(account_id)
    .fetch_all(pool)
    .await?)
}

pub async fn paid_through(
    executor: impl Executor<'_, Database = Sqlite>,
    account_id: &str,
) -> Result<Option<String>, DbError> {
    let row: Option<(Option<String>,)> =
        sqlx::query_as("SELECT paid_through_at FROM accounts WHERE account_id = ?")
            .bind(account_id)
            .fetch_optional(executor)
            .await?;
    Ok(row.and_then(|(p,)| p))
}

pub async fn set_paid_through(
    executor: impl Executor<'_, Database = Sqlite>,
    account_id: &str,
    paid_through: Option<&str>,
) -> Result<bool, DbError> {
    let result = sqlx::query("UPDATE accounts SET paid_through_at = ? WHERE account_id = ?")
        .bind(paid_through)
        .bind(account_id)
        .execute(executor)
        .await?;
    Ok(result.rows_affected() > 0)
}

/// What an account stores against its plan, in bytes of sealed data: each
/// note's current body (not its history, which is kept as long as the plan
/// keeps history and is not charged for), the notes' sealed metadata, the
/// sealed documents, and proposals still waiting for review.
///
/// The head is found per note through `idx_snapshots_note_created`, so this
/// costs one index probe per note rather than a scan of all history.
pub async fn storage_bytes(
    executor: impl Executor<'_, Database = Sqlite>,
    account_id: &str,
) -> Result<i64, DbError> {
    let (bytes,): (i64,) = sqlx::query_as(
        "SELECT \
           COALESCE((SELECT SUM(length(s.payload)) FROM notes n JOIN snapshots s \
                       ON s.rowid = (SELECT s2.rowid FROM snapshots s2 WHERE s2.note_id = n.note_id \
                                     ORDER BY s2.created_at DESC, s2.rowid DESC LIMIT 1) \
                     WHERE n.account_id = ?1), 0) \
         + COALESCE((SELECT SUM(length(COALESCE(meta, ''))) FROM notes WHERE account_id = ?1), 0) \
         + COALESCE((SELECT SUM(length(payload)) FROM vault_docs WHERE account_id = ?1), 0) \
         + COALESCE((SELECT SUM(length(body_ciphertext) + length(COALESCE(meta, ''))) \
                     FROM proposals WHERE account_id = ?1 AND status = 'pending'), 0)",
    )
    .bind(account_id)
    .fetch_one(executor)
    .await?;
    Ok(bytes)
}

/// Drop history older than `before` (keeping each note's head) for accounts
/// not paid through `now`: the free plan keeps a month of history. Returns
/// how many snapshots went.
pub async fn prune_free_history(pool: &DbPool, before: &str, now: &str) -> Result<u64, DbError> {
    Ok(sqlx::query(
        "DELETE FROM snapshots WHERE created_at < ?1 \
           AND rowid NOT IN (SELECT (SELECT s2.rowid FROM snapshots s2 \
                                     WHERE s2.note_id = n.note_id \
                                     ORDER BY s2.created_at DESC, s2.rowid DESC LIMIT 1) \
                             FROM notes n) \
           AND note_id IN (SELECT n.note_id FROM notes n JOIN accounts a \
                             ON a.account_id = n.account_id \
                           WHERE a.paid_through_at IS NULL OR a.paid_through_at <= ?2)",
    )
    .bind(before)
    .bind(now)
    .execute(pool)
    .await?
    .rows_affected())
}

/// The total length of the sealed metadata currently on these notes, to
/// charge a metadata rewrite only for what it adds.
pub async fn meta_bytes_of(
    executor: impl Executor<'_, Database = Sqlite>,
    account_id: &str,
    note_ids: &[&str],
) -> Result<i64, DbError> {
    if note_ids.is_empty() {
        return Ok(0);
    }
    let placeholders = vec!["?"; note_ids.len()].join(", ");
    let sql = format!(
        "SELECT COALESCE(SUM(length(COALESCE(meta, ''))), 0) FROM notes \
         WHERE account_id = ? AND note_id IN ({placeholders})"
    );
    let mut q = sqlx::query_as::<_, (i64,)>(&sql).bind(account_id);
    for id in note_ids {
        q = q.bind(*id);
    }
    Ok(q.fetch_one(executor).await?.0)
}

/// Bridges connected now (approved, not revoked).
pub async fn active_bridges(
    executor: impl Executor<'_, Database = Sqlite>,
    account_id: &str,
) -> Result<i64, DbError> {
    let (n,): (i64,) = sqlx::query_as(
        "SELECT count(*) FROM mcp_pairings \
         WHERE account_id = ? AND public_key IS NOT NULL AND revoked_at IS NULL",
    )
    .bind(account_id)
    .fetch_one(executor)
    .await?;
    Ok(n)
}

/// Delete an account and everything it owns. Most rows go by foreign-key
/// cascade; the event ring and the failure log carry the id without one.
pub async fn delete_account(
    executor: &mut sqlx::SqliteConnection,
    account_id: &str,
) -> Result<bool, DbError> {
    sqlx::query("DELETE FROM events WHERE account_id = ?")
        .bind(account_id)
        .execute(&mut *executor)
        .await?;
    sqlx::query("DELETE FROM auth_failures WHERE account_id = ?")
        .bind(account_id)
        .execute(&mut *executor)
        .await?;
    let result = sqlx::query("DELETE FROM accounts WHERE account_id = ?")
        .bind(account_id)
        .execute(&mut *executor)
        .await?;
    Ok(result.rows_affected() > 0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::notes::{
        self,
        tests::{note_sample, pool_with_account},
    };
    use crate::snapshots::{self, SnapshotRow};

    fn snap(id: &str, payload: &str, at: &str) -> SnapshotRow {
        SnapshotRow {
            snapshot_id: id.into(),
            note_id: "n1".into(),
            payload: payload.into(),
            nonce: String::new(),
            associated_data: String::new(),
            op_count: 0,
            created_at: at.into(),
        }
    }

    #[tokio::test]
    async fn storage_counts_current_bodies_and_pruning_keeps_them() {
        let pool = pool_with_account("acct").await;
        notes::insert(&pool, &note_sample("n1", "acct"))
            .await
            .unwrap();
        snapshots::insert(&pool, &snap("s_old", "aaaaaaaaaa", "2026-01-01T00:00:00Z"))
            .await
            .unwrap();
        snapshots::insert(&pool, &snap("s_head", "bbbb", "2026-09-01T00:00:00Z"))
            .await
            .unwrap();
        // Ten bytes of history are not charged; the four-byte head is.
        assert_eq!(storage_bytes(&pool, "acct").await.unwrap(), 4);

        let gone = prune_free_history(&pool, "2026-08-01T00:00:00Z", "2026-10-10T00:00:00Z")
            .await
            .unwrap();
        assert_eq!(gone, 1);
        let left: Vec<(String,)> = sqlx::query_as("SELECT snapshot_id FROM snapshots")
            .fetch_all(&pool)
            .await
            .unwrap();
        assert_eq!(left, vec![("s_head".to_string(),)]);

        // A paid account keeps its history.
        snapshots::insert(&pool, &snap("s_mid", "cc", "2026-02-01T00:00:00Z"))
            .await
            .unwrap();
        sqlx::query("UPDATE accounts SET paid_through_at = '2099-01-01T00:00:00Z'")
            .execute(&pool)
            .await
            .unwrap();
        assert_eq!(
            prune_free_history(&pool, "2026-08-01T00:00:00Z", "2026-10-10T00:00:00Z")
                .await
                .unwrap(),
            0
        );
    }
}
