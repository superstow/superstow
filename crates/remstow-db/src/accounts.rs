use serde::{Deserialize, Serialize};
use sqlx::FromRow;

use crate::error::DbError;
use crate::pool::DbPool;
use crate::types::AccountStatus;

#[derive(Debug, Clone, FromRow, Serialize, Deserialize)]
pub struct AccountRow {
    pub account_id: String,
    pub passphrase_hash: String,
    /// JSON-serialised `KdfParams` wire type.
    pub kdf_params: String,
    pub status: AccountStatus,
    pub paid_through_at: Option<String>,
    pub last_login_at: Option<String>,
    pub polar_customer_id: Option<String>,
    pub created_at: String,
}

pub async fn insert(pool: &DbPool, row: &AccountRow) -> Result<(), DbError> {
    sqlx::query(
        "INSERT INTO accounts \
         (account_id, passphrase_hash, kdf_params, status, paid_through_at, \
          last_login_at, polar_customer_id, created_at) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&row.account_id)
    .bind(&row.passphrase_hash)
    .bind(&row.kdf_params)
    .bind(row.status)
    .bind(&row.paid_through_at)
    .bind(&row.last_login_at)
    .bind(&row.polar_customer_id)
    .bind(&row.created_at)
    .execute(pool)
    .await?;
    Ok(())
}

pub async fn get_by_id(
    executor: impl sqlx::Executor<'_, Database = sqlx::Sqlite>,
    account_id: &str,
) -> Result<Option<AccountRow>, DbError> {
    let row = sqlx::query_as::<_, AccountRow>("SELECT * FROM accounts WHERE account_id = ?")
        .bind(account_id)
        .fetch_optional(executor)
        .await?;
    Ok(row)
}

/// Fetch only the `kdf_params` JSON for `account_id`. Used by the
/// login-params endpoint, which must avoid leaking other account fields.
pub async fn get_kdf_params(pool: &DbPool, account_id: &str) -> Result<Option<String>, DbError> {
    let row: Option<(String,)> =
        sqlx::query_as("SELECT kdf_params FROM accounts WHERE account_id = ?")
            .bind(account_id)
            .fetch_optional(pool)
            .await?;
    Ok(row.map(|(s,)| s))
}

/// Resolve a Polar billing customer id to its account. Used by the
/// Phase 8 webhook handler. Backed by the partial-unique index in the
/// migration, so this is an O(1) lookup.
pub async fn get_by_polar_customer_id(
    pool: &DbPool,
    polar_customer_id: &str,
) -> Result<Option<AccountRow>, DbError> {
    let row = sqlx::query_as::<_, AccountRow>("SELECT * FROM accounts WHERE polar_customer_id = ?")
        .bind(polar_customer_id)
        .fetch_optional(pool)
        .await?;
    Ok(row)
}

pub async fn touch_last_login(pool: &DbPool, account_id: &str, when: &str) -> Result<(), DbError> {
    sqlx::query("UPDATE accounts SET last_login_at = ? WHERE account_id = ?")
        .bind(when)
        .bind(account_id)
        .execute(pool)
        .await?;
    Ok(())
}

/// Replace the stored login hash and the KDF parameters it was made under.
pub async fn set_passphrase(
    executor: impl sqlx::Executor<'_, Database = sqlx::Sqlite>,
    account_id: &str,
    stored_hash: &str,
    kdf_params_json: &str,
) -> Result<(), DbError> {
    sqlx::query("UPDATE accounts SET passphrase_hash = ?, kdf_params = ? WHERE account_id = ?")
        .bind(stored_hash)
        .bind(kdf_params_json)
        .bind(account_id)
        .execute(executor)
        .await?;
    Ok(())
}

/// Set an account's lifecycle status (active/lapsed/closed). Used by billing
/// reconciliation; also lets tests exercise the lapsed-account paths.
pub async fn set_status(
    pool: &DbPool,
    account_id: &str,
    status: crate::types::AccountStatus,
) -> Result<(), DbError> {
    sqlx::query("UPDATE accounts SET status = ? WHERE account_id = ?")
        .bind(status)
        .bind(account_id)
        .execute(pool)
        .await?;
    Ok(())
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::pool::test_pool;

    pub(crate) fn sample(account_id: &str) -> AccountRow {
        AccountRow {
            account_id: account_id.into(),
            passphrase_hash: "abc123def456".into(),
            kdf_params: r#"{"algorithm":"argon2id","v":19,"t":2,"m":19456,"p":1,"salt":"AAAA"}"#
                .into(),
            status: AccountStatus::Active,
            paid_through_at: None,
            last_login_at: None,
            polar_customer_id: None,
            created_at: "2026-05-23T00:00:00Z".into(),
        }
    }

    #[tokio::test]
    async fn insert_and_get() {
        let pool = test_pool().await;
        let row = sample("ACRN-AAAA-BBBB-CCCC-DDDD");
        insert(&pool, &row).await.unwrap();
        let got = get_by_id(&pool, &row.account_id).await.unwrap().unwrap();
        assert_eq!(got.account_id, row.account_id);
        assert_eq!(got.status, AccountStatus::Active);
    }

    #[tokio::test]
    async fn kdf_params_extracted_in_isolation() {
        let pool = test_pool().await;
        insert(&pool, &sample("ACRN-KDFP")).await.unwrap();
        let params = get_kdf_params(&pool, "ACRN-KDFP").await.unwrap().unwrap();
        assert!(params.contains("argon2id"));
    }

    #[tokio::test]
    async fn touch_last_login_updates_column() {
        let pool = test_pool().await;
        insert(&pool, &sample("ACRN-LOGI")).await.unwrap();
        touch_last_login(&pool, "ACRN-LOGI", "2026-05-24T01:02:03Z")
            .await
            .unwrap();
        let got = get_by_id(&pool, "ACRN-LOGI").await.unwrap().unwrap();
        assert_eq!(got.last_login_at.as_deref(), Some("2026-05-24T01:02:03Z"));
    }

    #[tokio::test]
    async fn polar_customer_lookup() {
        let pool = test_pool().await;
        let mut row = sample("ACRN-PLAR");
        row.polar_customer_id = Some("cus_abc123".into());
        insert(&pool, &row).await.unwrap();

        let got = get_by_polar_customer_id(&pool, "cus_abc123")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(got.account_id, "ACRN-PLAR");
        assert!(get_by_polar_customer_id(&pool, "cus_nope")
            .await
            .unwrap()
            .is_none());
    }

    #[tokio::test]
    async fn polar_customer_unique() {
        let pool = test_pool().await;
        let mut a = sample("ACRN-A1");
        let mut b = sample("ACRN-A2");
        a.polar_customer_id = Some("cus_dup".into());
        b.polar_customer_id = Some("cus_dup".into());
        insert(&pool, &a).await.unwrap();
        // Second insert with the same polar_customer_id must fail.
        assert!(insert(&pool, &b).await.is_err());
    }

    #[tokio::test]
    async fn multiple_null_polar_ids_allowed() {
        // The partial unique index excludes NULL, so many accounts can
        // legitimately have polar_customer_id = NULL.
        let pool = test_pool().await;
        insert(&pool, &sample("ACRN-N1")).await.unwrap();
        insert(&pool, &sample("ACRN-N2")).await.unwrap();
    }
}
