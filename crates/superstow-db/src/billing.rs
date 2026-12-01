//! Paid time, payments and storage use.
//!
//! An account is on the paid plan while `accounts.paid_through_at` is in the
//! future. Payments extend it; a full refund takes the time back. What an
//! account stores is the sum of the sealed bytes it holds.

use serde::{Deserialize, Serialize};
use sqlx::{Executor, FromRow, Sqlite};

use crate::error::DbError;
use crate::pool::DbPool;
use crate::sql::{bind_in, placeholders};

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
/// costs one index probe per note rather than a scan of all history, but it still
/// reads every current body. The full count, kept as the reference `stored_usage`
/// is tested against; not for the write path.
pub async fn storage_bytes(
    executor: impl Executor<'_, Database = Sqlite>,
    account_id: &str,
) -> Result<i64, DbError> {
    let (bytes,): (i64,) = sqlx::query_as(concat!(
        "SELECT \
           COALESCE((SELECT SUM(length(s.payload)) FROM notes n JOIN snapshots s \
                       ON s.rowid = (SELECT s2.rowid FROM snapshots s2 WHERE s2.note_id = n.note_id ",
        head_first!("s2"),
        ") \
                     WHERE n.account_id = ?1), 0) \
         + COALESCE((SELECT SUM(length(COALESCE(meta, ''))) FROM notes WHERE account_id = ?1), 0) \
         + COALESCE((SELECT SUM(length(payload)) FROM vault_docs WHERE account_id = ?1), 0) \
         + COALESCE((SELECT SUM(length(body_ciphertext) + length(COALESCE(meta, ''))) \
                     FROM proposals WHERE account_id = ?1 AND status = 'pending'), 0)",
    ))
    .bind(account_id)
    .fetch_one(executor)
    .await?;
    Ok(bytes)
}

/// What an account stores against its plan, from the figure the database keeps
/// current in the same transaction as every write that changes it (see the
/// `storage_usage_*` triggers). One primary-key read, however much is stored, so
/// it is safe to ask inside a write transaction. Always equals `storage_bytes`.
pub async fn stored_usage(
    executor: impl Executor<'_, Database = Sqlite>,
    account_id: &str,
) -> Result<i64, DbError> {
    let row: Option<(i64,)> =
        sqlx::query_as("SELECT storage_bytes FROM accounts WHERE account_id = ?")
            .bind(account_id)
            .fetch_optional(executor)
            .await?;
    Ok(row.map_or(0, |(bytes,)| bytes))
}

/// Drop history older than `before` (keeping each note's head) for accounts
/// on the free rule: never paid, or paid time that ended by `lapsed_before`.
/// Paid time that ended later is in its grace period and keeps its history.
/// Returns how many snapshots went.
pub async fn prune_free_history(
    pool: &DbPool,
    before: &str,
    lapsed_before: &str,
) -> Result<u64, DbError> {
    Ok(sqlx::query(concat!(
        "DELETE FROM snapshots WHERE created_at < ?1 \
           AND rowid NOT IN (SELECT (SELECT s2.rowid FROM snapshots s2 \
                                     WHERE s2.note_id = n.note_id ",
        head_first!("s2"),
        ") \
                             FROM notes n) \
           AND note_id IN (SELECT n.note_id FROM notes n JOIN accounts a \
                             ON a.account_id = n.account_id \
                           WHERE a.paid_through_at IS NULL OR a.paid_through_at <= ?2)",
    ))
    .bind(before)
    .bind(lapsed_before)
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
    let sql = format!(
        "SELECT COALESCE(SUM(length(COALESCE(meta, ''))), 0) FROM notes \
         WHERE account_id = ? AND note_id IN ({})",
        placeholders(note_ids.len())
    );
    let q = sqlx::query_as::<_, (i64,)>(&sql).bind(account_id);
    Ok(bind_in(q, note_ids).fetch_one(executor).await?.0)
}

/// What a proposal counts against storage while it waits: its sealed body and
/// sealed metadata, as `storage_bytes` counts them. Zero once it is resolved (or
/// when there is no such proposal), since a resolved proposal is not counted.
pub async fn pending_proposal_bytes(
    executor: impl Executor<'_, Database = Sqlite>,
    account_id: &str,
    proposal_id: &str,
) -> Result<i64, DbError> {
    let (bytes,): (i64,) = sqlx::query_as(
        "SELECT COALESCE(SUM(length(body_ciphertext) + length(COALESCE(meta, ''))), 0) \
         FROM proposals WHERE account_id = ? AND proposal_id = ? AND status = 'pending'",
    )
    .bind(account_id)
    .bind(proposal_id)
    .fetch_one(executor)
    .await?;
    Ok(bytes)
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

    /// Two saves in the same instant: the later insert is the head, to the count
    /// and to the stored figure alike.
    #[tokio::test]
    async fn the_stored_figure_takes_the_later_of_two_snapshots_at_the_same_time() {
        let pool = pool_with_account("acct").await;
        notes::insert(&pool, &note_sample("n1", "acct"))
            .await
            .unwrap();
        let at = "2026-09-01T00:00:00Z";
        snapshots::insert(&pool, &snap("s_first", "aaaaaaaaaa", at))
            .await
            .unwrap();
        snapshots::insert(&pool, &snap("s_second", "bbbb", at))
            .await
            .unwrap();

        let full = storage_bytes(&pool, "acct").await.unwrap();
        assert_eq!(full, 4);
        assert_eq!(stored_usage(&pool, "acct").await.unwrap(), full);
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

    /// The free rule reaches an account that never paid, or whose paid time
    /// ended by `lapsed_before` (at that instant included). Paid time that
    /// ended later than that is still in its grace period: the history stays.
    #[tokio::test]
    async fn pruning_waits_out_the_grace_period_after_paid_time_ends() {
        use crate::accounts::{self, tests::sample as account_sample, AccountRow};
        use crate::pool::test_pool;

        let pool = test_pool().await;
        // (account, paid through, whether its old history goes)
        let cases = [
            ("ACRN-NEVER-PAID", None, true),
            ("ACRN-PAID-NOW", Some("2099-01-01T00:00:00Z"), false),
            ("ACRN-IN-GRACE", Some("2026-07-13T00:00:00Z"), false),
            ("ACRN-AT-CUTOFF", Some("2026-07-12T00:00:00Z"), true),
            ("ACRN-PAST-GRACE", Some("2026-07-11T00:00:00Z"), true),
        ];
        for (account, paid_through, _) in cases {
            accounts::insert(
                &pool,
                &AccountRow {
                    paid_through_at: paid_through.map(Into::into),
                    ..account_sample(account)
                },
            )
            .await
            .unwrap();
            let note_id = format!("n-{account}");
            notes::insert(&pool, &note_sample(&note_id, account))
                .await
                .unwrap();
            for (id, at) in [
                ("old", "2026-01-01T00:00:00Z"),
                ("head", "2026-09-01T00:00:00Z"),
            ] {
                snapshots::insert(
                    &pool,
                    &SnapshotRow {
                        note_id: note_id.clone(),
                        ..snap(&format!("{account}-{id}"), "aaaa", at)
                    },
                )
                .await
                .unwrap();
            }
        }

        let gone = prune_free_history(&pool, "2026-08-01T00:00:00Z", "2026-07-12T00:00:00Z")
            .await
            .unwrap();
        assert_eq!(gone, 3);
        for (account, _, pruned) in cases {
            let (left,): (i64,) = sqlx::query_as(
                "SELECT count(*) FROM snapshots s JOIN notes n ON n.note_id = s.note_id \
                 WHERE n.account_id = ?",
            )
            .bind(account)
            .fetch_one(&pool)
            .await
            .unwrap();
            assert_eq!(left, if pruned { 1 } else { 2 }, "{account}");
        }
    }

    /// An account with data from before the stored figure existed gets it from a
    /// full recomputation when the migration runs, and every write after that
    /// moves it from there.
    #[tokio::test]
    async fn the_migration_backfills_the_stored_figure_from_a_full_recomputation() {
        use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions};
        use std::str::FromStr;

        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(
                SqliteConnectOptions::from_str("sqlite::memory:")
                    .unwrap()
                    .foreign_keys(true),
            )
            .await
            .unwrap();
        let migrator = sqlx::migrate!("./migrations");
        const BACKFILL: i64 = 38;
        for m in migrator.iter().filter(|m| m.version < BACKFILL) {
            sqlx::raw_sql(&m.sql).execute(&pool).await.unwrap();
        }

        sqlx::raw_sql(
            "INSERT INTO accounts (account_id, passphrase_hash, kdf_params, created_at) VALUES \
               ('A', 'h', '{}', 't'), ('B', 'h', '{}', 't'), ('EMPTY', 'h', '{}', 't'); \
             INSERT INTO mcp_pairings (pairing_id, account_id, label, created_at) VALUES \
               ('p', 'A', 'l', 't'); \
             INSERT INTO notes (note_id, account_id, frontmatter, created_at, updated_at, meta) \
             VALUES ('n1', 'A', '{}', 't', 't', 'mmmmm'), ('n2', 'A', '{}', 't', 't', NULL), \
                    ('n3', 'B', '{}', 't', 't', 'mm'); \
             INSERT INTO snapshots (snapshot_id, note_id, payload, nonce, associated_data, \
                                    op_count, created_at) VALUES \
               ('s1', 'n1', 'old-old-old', '', '', 0, '1'), ('s2', 'n1', 'head', '', '', 0, '2'), \
               ('s3', 'n3', 'other', '', '', 0, '1'); \
             INSERT INTO vault_docs (account_id, name, payload, version, updated_at) VALUES \
               ('A', 'folders', 'ddd', 1, 't'); \
             INSERT INTO proposals (proposal_id, account_id, pairing_id, body_ciphertext, nonce, \
                                    associated_data, status, created_at, meta) VALUES \
               ('w', 'A', 'p', 'waiting', '', '', 'pending', 't', 'x'), \
               ('r', 'A', 'p', 'resolved-is-not-counted', '', '', 'rejected', 't', NULL);",
        )
        .execute(&pool)
        .await
        .unwrap();

        for m in migrator.iter().filter(|m| m.version >= BACKFILL) {
            sqlx::raw_sql(&m.sql).execute(&pool).await.unwrap();
        }

        // head 4 + meta 5 + document 3 + proposal 7 + its meta 1
        assert_eq!(stored_usage(&pool, "A").await.unwrap(), 20);
        for account in ["A", "B", "EMPTY"] {
            assert_eq!(
                stored_usage(&pool, account).await.unwrap(),
                storage_bytes(&pool, account).await.unwrap(),
                "{account}"
            );
        }

        // Trusted from here on: a write moves the figure, not a recount.
        sqlx::query("UPDATE notes SET meta = 'm' WHERE note_id = 'n1'")
            .execute(&pool)
            .await
            .unwrap();
        assert_eq!(stored_usage(&pool, "A").await.unwrap(), 16);
    }

    /// Payments moved from Polar to Dodo: orders already recorded under
    /// Polar keep their rows, and Dodo orders can be recorded after.
    #[tokio::test]
    async fn the_dodo_migration_keeps_polar_orders_and_takes_dodo_ones() {
        use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions};
        use std::str::FromStr;

        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(
                SqliteConnectOptions::from_str("sqlite::memory:")
                    .unwrap()
                    .foreign_keys(true),
            )
            .await
            .unwrap();
        let migrator = sqlx::migrate!("./migrations");
        const DODO: i64 = 42;
        for m in migrator.iter().filter(|m| m.version < DODO) {
            sqlx::raw_sql(&m.sql).execute(&pool).await.unwrap();
        }
        sqlx::raw_sql(
            "INSERT INTO accounts (account_id, passphrase_hash, kdf_params, created_at) VALUES \
               ('A', 'h', '{}', 't'); \
             INSERT INTO payments (payment_id, account_id, provider, provider_order_id, months, \
                                   amount_cents, currency, created_at) VALUES \
               ('p1', 'A', 'polar', 'ord_1', 3, 1200, 'usd', 't');",
        )
        .execute(&pool)
        .await
        .unwrap();
        for m in migrator.iter().filter(|m| m.version >= DODO) {
            sqlx::raw_sql(&m.sql).execute(&pool).await.unwrap();
        }

        let row = |provider: &str, order: &str| PaymentRow {
            payment_id: format!("id_{order}"),
            account_id: "A".into(),
            provider: provider.into(),
            provider_order_id: order.into(),
            months: 1,
            amount_cents: 500,
            currency: "usd".into(),
            status: "paid".into(),
            created_at: "t".into(),
            refunded_at: None,
        };
        assert!(insert_payment(&pool, &row("dodo", "pay_1")).await.unwrap());
        assert!(!insert_payment(&pool, &row("dodo", "pay_1")).await.unwrap());
        assert!(insert_payment(&pool, &row("other", "x")).await.is_err());
        let kept = list_payments(&pool, "A").await.unwrap();
        assert_eq!(kept.len(), 2);
        assert!(kept.iter().any(|p| p.provider == "polar" && p.months == 3));
        // Closing the account still takes its payments with it.
        sqlx::query("DELETE FROM accounts")
            .execute(&pool)
            .await
            .unwrap();
        assert!(list_payments(&pool, "A").await.unwrap().is_empty());
    }
}
