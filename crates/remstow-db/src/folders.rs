//! Declared folders — folder paths that exist even with no notes in them.
//!
//! Folders are otherwise virtual (derived from the plaintext `notes.path`
//! column). A row here is an empty folder the user created so the explorer can
//! show it; once a note lands at the path the folder is also derived from the
//! note, and the row is harmless. Keyed on `(account_id, folder_path)`.

use serde::{Deserialize, Serialize};
use sqlx::{Executor, FromRow};

use crate::error::DbError;
use crate::pool::DbPool;

#[derive(Debug, Clone, FromRow, Serialize, Deserialize)]
pub struct FolderRow {
    pub account_id: String,
    pub folder_path: String,
    pub created_at: String,
    pub updated_at: String,
    pub deleted_at: Option<String>,
}

/// Declare a folder (idempotent). Keyed on `(account_id, folder_path)`.
/// Re-declaring a trashed folder clears `deleted_at`, restoring it.
pub async fn upsert(
    executor: impl Executor<'_, Database = sqlx::Sqlite>,
    account_id: &str,
    folder_path: &str,
    now: &str,
) -> Result<(), DbError> {
    sqlx::query(
        "INSERT INTO folders (account_id, folder_path, created_at, updated_at, deleted_at) \
         VALUES (?, ?, ?, ?, NULL) \
         ON CONFLICT(account_id, folder_path) DO UPDATE SET \
           updated_at = excluded.updated_at, \
           deleted_at = NULL",
    )
    .bind(account_id)
    .bind(folder_path)
    .bind(now)
    .bind(now)
    .execute(executor)
    .await?;
    Ok(())
}

/// Hard-delete a folder marker regardless of its `deleted_at` state. Used by
/// folder move to drop the source marker after the destination is written.
pub async fn delete_marker(
    executor: impl Executor<'_, Database = sqlx::Sqlite>,
    account_id: &str,
    folder_path: &str,
) -> Result<(), DbError> {
    sqlx::query("DELETE FROM folders WHERE account_id = ? AND folder_path = ?")
        .bind(account_id)
        .bind(folder_path)
        .execute(executor)
        .await?;
    Ok(())
}

/// True when a LIVE declared marker exists at `folder_path`. Used to detect a
/// folder-move target conflict.
pub async fn exists_live(
    executor: impl Executor<'_, Database = sqlx::Sqlite>,
    account_id: &str,
    folder_path: &str,
) -> Result<bool, DbError> {
    let row: (i64,) = sqlx::query_as(
        "SELECT count(*) FROM folders \
         WHERE account_id = ? AND folder_path = ? AND deleted_at IS NULL",
    )
    .bind(account_id)
    .bind(folder_path)
    .fetch_one(executor)
    .await?;
    Ok(row.0 > 0)
}

/// Soft-delete a folder marker. Returns `true` if a matching live row was modified.
pub async fn soft_delete(
    executor: impl Executor<'_, Database = sqlx::Sqlite>,
    account_id: &str,
    folder_path: &str,
    when: &str,
) -> Result<bool, DbError> {
    let result = sqlx::query(
        "UPDATE folders SET deleted_at = ?, updated_at = ? \
         WHERE account_id = ? AND folder_path = ? AND deleted_at IS NULL",
    )
    .bind(when)
    .bind(when)
    .bind(account_id)
    .bind(folder_path)
    .execute(executor)
    .await?;
    Ok(result.rows_affected() > 0)
}

/// Trash a folder, creating a marker if the folder was only derived from note
/// paths (no declared row). Always leaves a trashed (`deleted_at` set) marker so
/// the folder shows in the bin and can be restored as a unit. Idempotent.
pub async fn trash(
    executor: impl Executor<'_, Database = sqlx::Sqlite>,
    account_id: &str,
    folder_path: &str,
    when: &str,
) -> Result<(), DbError> {
    sqlx::query(
        "INSERT INTO folders (account_id, folder_path, created_at, updated_at, deleted_at) \
         VALUES (?, ?, ?, ?, ?) \
         ON CONFLICT(account_id, folder_path) DO UPDATE SET \
           deleted_at = excluded.deleted_at, \
           updated_at = excluded.updated_at",
    )
    .bind(account_id)
    .bind(folder_path)
    .bind(when)
    .bind(when)
    .bind(when)
    .execute(executor)
    .await?;
    Ok(())
}

/// Restore a soft-deleted folder marker. Returns `true` if a matching trashed row was modified.
pub async fn restore(
    executor: impl Executor<'_, Database = sqlx::Sqlite>,
    account_id: &str,
    folder_path: &str,
    when: &str,
) -> Result<bool, DbError> {
    let result = sqlx::query(
        "UPDATE folders SET deleted_at = NULL, updated_at = ? \
         WHERE account_id = ? AND folder_path = ? AND deleted_at IS NOT NULL",
    )
    .bind(when)
    .bind(account_id)
    .bind(folder_path)
    .execute(executor)
    .await?;
    Ok(result.rows_affected() > 0)
}

/// Hard-delete a single folder marker. Used for user-initiated permanent delete.
pub async fn purge(
    executor: impl Executor<'_, Database = sqlx::Sqlite>,
    account_id: &str,
    folder_path: &str,
) -> Result<bool, DbError> {
    let result = sqlx::query(
        "DELETE FROM folders WHERE account_id = ? AND folder_path = ? AND deleted_at IS NOT NULL",
    )
    .bind(account_id)
    .bind(folder_path)
    .execute(executor)
    .await?;
    Ok(result.rows_affected() > 0)
}

/// Hard-delete all expired folder markers. `before_when` is an ISO 8601 cutoff.
pub async fn purge_expired(
    executor: impl Executor<'_, Database = sqlx::Sqlite>,
    before_when: &str,
) -> Result<u64, DbError> {
    let result = sqlx::query("DELETE FROM folders WHERE deleted_at IS NOT NULL AND deleted_at < ?")
        .bind(before_when)
        .execute(executor)
        .await?;
    Ok(result.rows_affected())
}

/// All declared folders for an account. When `include_deleted` is false only live
/// folders are returned; when true every row is returned ordered by `updated_at DESC`.
pub async fn list_for_account(
    pool: &DbPool,
    account_id: &str,
    include_deleted: bool,
) -> Result<Vec<FolderRow>, DbError> {
    let sql = if include_deleted {
        "SELECT * FROM folders WHERE account_id = ? ORDER BY updated_at DESC"
    } else {
        "SELECT * FROM folders WHERE account_id = ? AND deleted_at IS NULL ORDER BY folder_path"
    };
    let rows = sqlx::query_as::<_, FolderRow>(sql)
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
    async fn upsert_list_purge_roundtrip() {
        let pool = pool_with_account("ACRN-F").await;

        upsert(&pool, "ACRN-F", "captures", "2026-06-13T00:00:00Z")
            .await
            .unwrap();
        // Re-upsert is idempotent (no duplicate row).
        upsert(&pool, "ACRN-F", "captures", "2026-06-13T00:01:00Z")
            .await
            .unwrap();
        let rows = list_for_account(&pool, "ACRN-F", false).await.unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].folder_path, "captures");
        assert!(rows[0].deleted_at.is_none());

        // Account isolation: another account sees nothing.
        let other = pool_with_account("ACRN-OTHER").await;
        assert!(list_for_account(&other, "ACRN-OTHER", false)
            .await
            .unwrap()
            .is_empty());

        assert!(
            soft_delete(&pool, "ACRN-F", "captures", "2026-06-13T01:00:00Z")
                .await
                .unwrap()
        );
        assert!(purge(&pool, "ACRN-F", "captures").await.unwrap());
        assert!(!purge(&pool, "ACRN-F", "captures").await.unwrap());
        assert!(list_for_account(&pool, "ACRN-F", true)
            .await
            .unwrap()
            .is_empty());
    }

    #[tokio::test]
    async fn trash_creates_a_marker_for_a_derived_folder() {
        let pool = pool_with_account("ACRN-FT").await;

        // No declared row exists (the folder is derived from note paths); trash
        // must still leave a trashed marker so the folder shows in the bin.
        assert!(list_for_account(&pool, "ACRN-FT", true)
            .await
            .unwrap()
            .is_empty());
        trash(&pool, "ACRN-FT", "captures", "2026-06-13T01:00:00Z")
            .await
            .unwrap();
        let all = list_for_account(&pool, "ACRN-FT", true).await.unwrap();
        assert_eq!(all.len(), 1);
        assert_eq!(all[0].deleted_at.as_deref(), Some("2026-06-13T01:00:00Z"));
        // It's trashed, so it isn't a live folder.
        assert!(list_for_account(&pool, "ACRN-FT", false)
            .await
            .unwrap()
            .is_empty());

        // Restore brings it back as a live (now declared) folder.
        assert!(
            restore(&pool, "ACRN-FT", "captures", "2026-06-13T02:00:00Z")
                .await
                .unwrap()
        );
        assert_eq!(
            list_for_account(&pool, "ACRN-FT", false)
                .await
                .unwrap()
                .len(),
            1
        );
    }

    #[tokio::test]
    async fn soft_delete_and_restore_roundtrip() {
        let pool = pool_with_account("ACRN-FSR").await;

        upsert(&pool, "ACRN-FSR", "captures", "2026-06-13T00:00:00Z")
            .await
            .unwrap();
        assert!(
            soft_delete(&pool, "ACRN-FSR", "captures", "2026-06-13T01:00:00Z")
                .await
                .unwrap()
        );
        // Idempotent: second soft-delete on a trashed row is a no-op.
        assert!(
            !soft_delete(&pool, "ACRN-FSR", "captures", "2026-06-13T01:00:00Z")
                .await
                .unwrap()
        );

        let live = list_for_account(&pool, "ACRN-FSR", false).await.unwrap();
        assert!(live.is_empty());

        let all = list_for_account(&pool, "ACRN-FSR", true).await.unwrap();
        assert_eq!(all.len(), 1);
        assert_eq!(all[0].deleted_at.as_deref(), Some("2026-06-13T01:00:00Z"));

        assert!(
            restore(&pool, "ACRN-FSR", "captures", "2026-06-13T02:00:00Z")
                .await
                .unwrap()
        );
        let restored = list_for_account(&pool, "ACRN-FSR", false).await.unwrap();
        assert_eq!(restored.len(), 1);
        assert!(restored[0].deleted_at.is_none());
    }

    #[tokio::test]
    async fn purge_expired_only_removes_old_trash() {
        let pool = pool_with_account("ACRN-FPE").await;

        upsert(&pool, "ACRN-FPE", "old", "2026-06-01T00:00:00Z")
            .await
            .unwrap();
        upsert(&pool, "ACRN-FPE", "new", "2026-06-01T00:00:00Z")
            .await
            .unwrap();
        soft_delete(&pool, "ACRN-FPE", "old", "2026-06-01T00:00:00Z")
            .await
            .unwrap();
        soft_delete(&pool, "ACRN-FPE", "new", "2026-06-13T00:00:00Z")
            .await
            .unwrap();

        // Cutoff between the two deletion timestamps.
        let purged = purge_expired(&pool, "2026-06-07T00:00:00Z").await.unwrap();
        assert_eq!(purged, 1);

        let all = list_for_account(&pool, "ACRN-FPE", true).await.unwrap();
        assert_eq!(all.len(), 1);
        assert_eq!(all[0].folder_path, "new");
    }
}
