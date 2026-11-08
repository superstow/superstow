//! Browsers that have signed in to an account before, by the hash of their
//! device cookie with the account id, so one browser's rows for two accounts
//! share nothing. A sign-in from one spends its own guess budget instead of the
//! account's (see migration 040).

use sqlx::Executor;

use crate::error::DbError;

/// Whether this device has signed in to this account.
pub async fn is_known(
    executor: impl Executor<'_, Database = sqlx::Sqlite>,
    device_hash: &str,
    account_id: &str,
) -> Result<bool, DbError> {
    let found: Option<i64> =
        sqlx::query_scalar("SELECT 1 FROM known_devices WHERE device_hash = ? AND account_id = ?")
            .bind(device_hash)
            .bind(account_id)
            .fetch_optional(executor)
            .await?;
    Ok(found.is_some())
}

/// Record a sign-in from this device, then forget all but the account's `keep`
/// most recently used devices, so one account cannot grow the table without
/// bound by signing in over and over without the cookie.
pub async fn remember(
    tx: &mut sqlx::Transaction<'static, sqlx::Sqlite>,
    device_hash: &str,
    account_id: &str,
    now: &str,
    keep: u32,
) -> Result<(), DbError> {
    sqlx::query(
        "INSERT INTO known_devices (device_hash, account_id, created_at, last_used_at) \
         VALUES (?1, ?2, ?3, ?3) \
         ON CONFLICT(device_hash, account_id) DO UPDATE SET last_used_at = excluded.last_used_at",
    )
    .bind(device_hash)
    .bind(account_id)
    .bind(now)
    .execute(&mut **tx)
    .await?;
    sqlx::query(
        "DELETE FROM known_devices WHERE account_id = ?1 AND device_hash NOT IN \
         (SELECT device_hash FROM known_devices WHERE account_id = ?1 \
          ORDER BY last_used_at DESC, rowid DESC LIMIT ?2)",
    )
    .bind(account_id)
    .bind(keep)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

/// Forget every device of an account but `keep` (its passphrase changed, from
/// the device `keep` names, if any).
pub async fn forget_account(
    executor: impl Executor<'_, Database = sqlx::Sqlite>,
    account_id: &str,
    keep: Option<&str>,
) -> Result<u64, DbError> {
    Ok(
        sqlx::query("DELETE FROM known_devices WHERE account_id = ? AND device_hash IS NOT ?")
            .bind(account_id)
            .bind(keep)
            .execute(executor)
            .await?
            .rows_affected(),
    )
}

/// Forget devices not used since `before` (ISO 8601).
pub async fn forget_unused(
    executor: impl Executor<'_, Database = sqlx::Sqlite>,
    before: &str,
) -> Result<u64, DbError> {
    Ok(
        sqlx::query("DELETE FROM known_devices WHERE last_used_at < ?")
            .bind(before)
            .execute(executor)
            .await?
            .rows_affected(),
    )
}
