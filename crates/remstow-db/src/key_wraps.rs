//! The account's wrapped content key, one row per unlock method.
//!
//! See `migrations/015_key_wraps.sql` for why the content key is stored rather
//! than derived. This module is storage only — wrapping and unwrapping are
//! crypto and belong to the adapter that holds the key.

use serde::{Deserialize, Serialize};
use sqlx::{Executor, FromRow};

use crate::error::DbError;
use crate::pool::DbPool;

/// How a wrap is opened. A vault may have one of each, over the same content
/// key, which is what lets a keyring vault later gain a passphrase.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, sqlx::Type)]
#[sqlx(type_name = "TEXT", rename_all = "snake_case")]
#[serde(rename_all = "snake_case")]
pub enum WrapMethod {
    Passphrase,
    Keyring,
}

impl WrapMethod {
    pub fn as_str(self) -> &'static str {
        match self {
            WrapMethod::Passphrase => "passphrase",
            WrapMethod::Keyring => "keyring",
        }
    }
}

#[derive(Debug, Clone, FromRow)]
pub struct KeyWrapRow {
    pub account_id: String,
    pub method: WrapMethod,
    pub wrapped_key: String,
    /// JSON `KdfParams` — the cost that produced *this* wrap's KEK.
    pub kdf_params: String,
    pub created_at: String,
    pub updated_at: String,
}

/// Create or replace a wrap. Re-wrapping a method replaces it rather than
/// accumulating, so a passphrase change leaves exactly one passphrase door.
pub async fn upsert(
    executor: impl Executor<'_, Database = sqlx::Sqlite>,
    row: &KeyWrapRow,
) -> Result<(), DbError> {
    sqlx::query(
        "INSERT INTO key_wraps \
         (account_id, method, wrapped_key, kdf_params, created_at, updated_at) \
         VALUES (?, ?, ?, ?, ?, ?) \
         ON CONFLICT(account_id, method) DO UPDATE SET \
           wrapped_key = excluded.wrapped_key, \
           kdf_params  = excluded.kdf_params, \
           updated_at  = excluded.updated_at",
    )
    .bind(&row.account_id)
    .bind(row.method.as_str())
    .bind(&row.wrapped_key)
    .bind(&row.kdf_params)
    .bind(&row.created_at)
    .bind(&row.updated_at)
    .execute(executor)
    .await?;
    Ok(())
}

/// Insert a wrap only if the account has **no** wraps at all. Returns whether
/// it was inserted.
///
/// One statement, so two concurrent first-door requests cannot both win: the
/// existence check and the insert are atomic under SQLite's write lock. This is
/// what stops a stolen session from replacing an existing door with one whose
/// passphrase the thief chose.
pub async fn insert_if_account_has_none(pool: &DbPool, row: &KeyWrapRow) -> Result<bool, DbError> {
    let res = sqlx::query(
        "INSERT INTO key_wraps \
         (account_id, method, wrapped_key, kdf_params, created_at, updated_at) \
         SELECT ?, ?, ?, ?, ?, ? \
         WHERE NOT EXISTS (SELECT 1 FROM key_wraps WHERE account_id = ?)",
    )
    .bind(&row.account_id)
    .bind(row.method.as_str())
    .bind(&row.wrapped_key)
    .bind(&row.kdf_params)
    .bind(&row.created_at)
    .bind(&row.updated_at)
    .bind(&row.account_id)
    .execute(pool)
    .await?;
    Ok(res.rows_affected() == 1)
}

/// Whether the account has any door at all.
pub async fn account_has_any(pool: &DbPool, account_id: &str) -> Result<bool, DbError> {
    let row: Option<(i64,)> =
        sqlx::query_as("SELECT 1 FROM key_wraps WHERE account_id = ? LIMIT 1")
            .bind(account_id)
            .fetch_optional(pool)
            .await?;
    Ok(row.is_some())
}

/// The wrap for one method, or `None` if that door does not exist.
pub async fn get(
    pool: &DbPool,
    account_id: &str,
    method: WrapMethod,
) -> Result<Option<KeyWrapRow>, DbError> {
    Ok(sqlx::query_as::<_, KeyWrapRow>(
        "SELECT * FROM key_wraps WHERE account_id = ? AND method = ?",
    )
    .bind(account_id)
    .bind(method.as_str())
    .fetch_optional(pool)
    .await?)
}

/// Every door onto this vault.
pub async fn list_for_account(pool: &DbPool, account_id: &str) -> Result<Vec<KeyWrapRow>, DbError> {
    Ok(
        sqlx::query_as::<_, KeyWrapRow>("SELECT * FROM key_wraps WHERE account_id = ?")
            .bind(account_id)
            .fetch_all(pool)
            .await?,
    )
}

/// Remove one door. Returns whether a row went.
///
/// The caller is responsible for not removing the last one: a vault with no
/// wraps cannot be opened by anyone, ever.
pub async fn delete(pool: &DbPool, account_id: &str, method: WrapMethod) -> Result<bool, DbError> {
    let res = sqlx::query("DELETE FROM key_wraps WHERE account_id = ? AND method = ?")
        .bind(account_id)
        .bind(method.as_str())
        .execute(pool)
        .await?;
    Ok(res.rows_affected() > 0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pool::test_pool;

    async fn account(pool: &DbPool) -> String {
        let id = "ACRN-TEST-0001".to_string();
        sqlx::query(
            "INSERT INTO accounts (account_id, passphrase_hash, kdf_params, status, created_at) \
             VALUES (?, 'h', '{}', 'active', '2026-01-01T00:00:00Z')",
        )
        .bind(&id)
        .execute(pool)
        .await
        .expect("account");
        id
    }

    fn row(account_id: &str, method: WrapMethod, wrapped: &str) -> KeyWrapRow {
        KeyWrapRow {
            account_id: account_id.into(),
            method,
            wrapped_key: wrapped.into(),
            kdf_params: "{}".into(),
            created_at: "2026-01-01T00:00:00Z".into(),
            updated_at: "2026-01-01T00:00:00Z".into(),
        }
    }

    #[tokio::test]
    async fn a_wrap_round_trips() {
        let pool = test_pool().await;
        let acc = account(&pool).await;
        upsert(&pool, &row(&acc, WrapMethod::Passphrase, "env1"))
            .await
            .unwrap();

        let got = get(&pool, &acc, WrapMethod::Passphrase)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(got.wrapped_key, "env1");
        assert_eq!(got.method, WrapMethod::Passphrase);
    }

    /// Two doors onto one vault is the point of the table.
    #[tokio::test]
    async fn a_vault_can_have_both_a_keyring_and_a_passphrase_door() {
        let pool = test_pool().await;
        let acc = account(&pool).await;
        upsert(&pool, &row(&acc, WrapMethod::Passphrase, "by-passphrase"))
            .await
            .unwrap();
        upsert(&pool, &row(&acc, WrapMethod::Keyring, "by-keyring"))
            .await
            .unwrap();

        let all = list_for_account(&pool, &acc).await.unwrap();
        assert_eq!(all.len(), 2);
    }

    /// Changing a passphrase must leave one passphrase door, not two.
    #[tokio::test]
    async fn re_wrapping_replaces_rather_than_accumulates() {
        let pool = test_pool().await;
        let acc = account(&pool).await;
        upsert(&pool, &row(&acc, WrapMethod::Passphrase, "old"))
            .await
            .unwrap();
        upsert(&pool, &row(&acc, WrapMethod::Passphrase, "new"))
            .await
            .unwrap();

        let all = list_for_account(&pool, &acc).await.unwrap();
        assert_eq!(all.len(), 1);
        assert_eq!(all[0].wrapped_key, "new");
    }

    #[tokio::test]
    async fn deleting_a_door_leaves_the_other() {
        let pool = test_pool().await;
        let acc = account(&pool).await;
        upsert(&pool, &row(&acc, WrapMethod::Passphrase, "p"))
            .await
            .unwrap();
        upsert(&pool, &row(&acc, WrapMethod::Keyring, "k"))
            .await
            .unwrap();

        assert!(delete(&pool, &acc, WrapMethod::Keyring).await.unwrap());
        assert!(!delete(&pool, &acc, WrapMethod::Keyring).await.unwrap());
        assert_eq!(list_for_account(&pool, &acc).await.unwrap().len(), 1);
    }

    /// Wraps belong to their account and must not be visible from another.
    #[tokio::test]
    async fn wraps_are_account_scoped() {
        let pool = test_pool().await;
        let acc = account(&pool).await;
        upsert(&pool, &row(&acc, WrapMethod::Passphrase, "mine"))
            .await
            .unwrap();

        assert!(get(&pool, "ACRN-OTHER", WrapMethod::Passphrase)
            .await
            .unwrap()
            .is_none());
        assert!(list_for_account(&pool, "ACRN-OTHER")
            .await
            .unwrap()
            .is_empty());
    }
}
