//! Declared folders — folder paths that exist even with no notes in them.
//!
//! Folders are otherwise virtual (derived from the plaintext `notes.path`
//! column). A row here is an empty folder the user created so the explorer can
//! show it; once a note lands at the path the folder is also derived from the
//! note, and the row is harmless. Keyed on `(account_id, folder_path)`.

use serde::{Deserialize, Serialize};
use sqlx::FromRow;

use crate::error::DbError;
use crate::pool::DbPool;

#[derive(Debug, Clone, FromRow, Serialize, Deserialize)]
pub struct FolderRow {
    pub account_id: String,
    pub folder_path: String,
    pub created_at: String,
    pub updated_at: String,
}

/// Declare a folder (idempotent). Keyed on `(account_id, folder_path)`.
pub async fn upsert(
    pool: &DbPool,
    account_id: &str,
    folder_path: &str,
    now: &str,
) -> Result<(), DbError> {
    sqlx::query(
        "INSERT INTO folders (account_id, folder_path, created_at, updated_at) \
         VALUES (?, ?, ?, ?) \
         ON CONFLICT(account_id, folder_path) DO UPDATE SET updated_at = excluded.updated_at",
    )
    .bind(account_id)
    .bind(folder_path)
    .bind(now)
    .bind(now)
    .execute(pool)
    .await?;
    Ok(())
}

/// Undeclare a folder. Returns `true` if a row was deleted.
pub async fn delete(pool: &DbPool, account_id: &str, folder_path: &str) -> Result<bool, DbError> {
    let result = sqlx::query("DELETE FROM folders WHERE account_id = ? AND folder_path = ?")
        .bind(account_id)
        .bind(folder_path)
        .execute(pool)
        .await?;
    Ok(result.rows_affected() > 0)
}

/// All declared folders for an account, ordered by path.
pub async fn list_for_account(pool: &DbPool, account_id: &str) -> Result<Vec<FolderRow>, DbError> {
    let rows = sqlx::query_as::<_, FolderRow>(
        "SELECT * FROM folders WHERE account_id = ? ORDER BY folder_path",
    )
    .bind(account_id)
    .fetch_all(pool)
    .await?;
    Ok(rows)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pool::test_pool;

    async fn pool_with_account(account_id: &str) -> DbPool {
        let pool = test_pool().await;
        sqlx::query(
            "INSERT INTO accounts (account_id, passphrase_hash, kdf_params, created_at) \
             VALUES (?, 'hash', '{}', '2026-06-13T00:00:00Z')",
        )
        .bind(account_id)
        .execute(&pool)
        .await
        .unwrap();
        pool
    }

    #[tokio::test]
    async fn upsert_list_delete_roundtrip() {
        let pool = pool_with_account("ACRN-F").await;

        upsert(&pool, "ACRN-F", "captures", "2026-06-13T00:00:00Z")
            .await
            .unwrap();
        // Re-upsert is idempotent (no duplicate row).
        upsert(&pool, "ACRN-F", "captures", "2026-06-13T00:01:00Z")
            .await
            .unwrap();
        let rows = list_for_account(&pool, "ACRN-F").await.unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].folder_path, "captures");

        // Account isolation: another account sees nothing.
        let other = pool_with_account("ACRN-OTHER").await;
        assert!(list_for_account(&other, "ACRN-OTHER")
            .await
            .unwrap()
            .is_empty());

        assert!(delete(&pool, "ACRN-F", "captures").await.unwrap());
        assert!(!delete(&pool, "ACRN-F", "captures").await.unwrap());
        assert!(list_for_account(&pool, "ACRN-F").await.unwrap().is_empty());
    }
}
