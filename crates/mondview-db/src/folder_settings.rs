//! Per-folder settings. Currently a single flag — `auto_accept` — that opts
//! a folder into the trusted-folder review-queue bypass (an MCP proposal
//! targeting the folder is committed without landing in the pending queue).
//!
//! Folder paths are plaintext server-side (the `notes.path` column is not
//! encrypted), so trust is a plain indexed lookup on the hot propose path.
//! Matching is longest-prefix: a row on `captures` covers `captures/2026-06`.

use serde::{Deserialize, Serialize};
use sqlx::FromRow;

use crate::error::DbError;
use crate::pool::DbPool;

#[derive(Debug, Clone, FromRow, Serialize, Deserialize)]
pub struct FolderSettingRow {
    pub account_id: String,
    pub folder_path: String,
    /// SQLite has no bool; the column is `INTEGER CHECK (auto_accept IN (0,1))`.
    pub auto_accept: bool,
    pub created_at: String,
    pub updated_at: String,
}

/// Create or update a folder's settings. Keyed on `(account_id, folder_path)`.
pub async fn upsert(
    pool: &DbPool,
    account_id: &str,
    folder_path: &str,
    auto_accept: bool,
    now: &str,
) -> Result<(), DbError> {
    sqlx::query(
        "INSERT INTO folder_settings (account_id, folder_path, auto_accept, created_at, updated_at) \
         VALUES (?, ?, ?, ?, ?) \
         ON CONFLICT(account_id, folder_path) \
         DO UPDATE SET auto_accept = excluded.auto_accept, updated_at = excluded.updated_at",
    )
    .bind(account_id)
    .bind(folder_path)
    .bind(auto_accept)
    .bind(now)
    .bind(now)
    .execute(pool)
    .await?;
    Ok(())
}

/// Remove a folder's settings. Returns `true` if a row was deleted.
pub async fn delete(pool: &DbPool, account_id: &str, folder_path: &str) -> Result<bool, DbError> {
    let result =
        sqlx::query("DELETE FROM folder_settings WHERE account_id = ? AND folder_path = ?")
            .bind(account_id)
            .bind(folder_path)
            .execute(pool)
            .await?;
    Ok(result.rows_affected() > 0)
}

/// All folder settings for an account, ordered by path.
pub async fn list_for_account(
    pool: &DbPool,
    account_id: &str,
) -> Result<Vec<FolderSettingRow>, DbError> {
    let rows = sqlx::query_as::<_, FolderSettingRow>(
        "SELECT * FROM folder_settings WHERE account_id = ? ORDER BY folder_path",
    )
    .bind(account_id)
    .fetch_all(pool)
    .await?;
    Ok(rows)
}

/// Whether a note at `path` falls inside a trusted (auto-accept) folder.
///
/// A `None` path (unfiled note) is never trusted. Matching is longest-prefix
/// over the path's folder ancestry: the note `captures/2026-06/x` is trusted
/// if a row exists for `captures`, `captures/2026-06`, or the full path, with
/// `auto_accept = 1`. The lookup loads the account's trusted folders once and
/// matches in memory (an account has at most a handful of trusted folders).
pub async fn is_path_trusted(
    pool: &DbPool,
    account_id: &str,
    path: Option<&str>,
) -> Result<bool, DbError> {
    let Some(path) = path else {
        return Ok(false);
    };
    let trusted: Vec<String> = sqlx::query_scalar(
        "SELECT folder_path FROM folder_settings \
         WHERE account_id = ? AND auto_accept = 1",
    )
    .bind(account_id)
    .fetch_all(pool)
    .await?;
    Ok(path_has_trusted_prefix(path, &trusted))
}

/// Pure prefix-match helper (extracted for unit testing). A trusted folder
/// `f` covers `path` when `path == f` or `path` starts with `f` followed by a
/// `/` — so `captures` covers `captures/x` but not `captures-archive/x`.
fn path_has_trusted_prefix(path: &str, trusted: &[String]) -> bool {
    trusted.iter().any(|folder| {
        let folder = folder.as_str();
        path == folder
            || path
                .strip_prefix(folder)
                .is_some_and(|rest| rest.starts_with('/'))
    })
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

    #[test]
    fn prefix_match_semantics() {
        let trusted = vec!["captures".to_string(), "work/notes".to_string()];
        assert!(path_has_trusted_prefix("captures", &trusted));
        assert!(path_has_trusted_prefix("captures/2026-06/x", &trusted));
        assert!(path_has_trusted_prefix("work/notes/deep/here", &trusted));
        // Sibling that merely shares a prefix string is NOT trusted.
        assert!(!path_has_trusted_prefix("captures-archive/x", &trusted));
        assert!(!path_has_trusted_prefix("work", &trusted));
        assert!(!path_has_trusted_prefix("other/x", &trusted));
    }

    #[tokio::test]
    async fn upsert_list_delete_roundtrip() {
        let pool = pool_with_account("ACRN-FS").await;

        upsert(&pool, "ACRN-FS", "captures", true, "2026-06-13T00:00:00Z")
            .await
            .unwrap();
        // Upsert again flips the flag.
        upsert(&pool, "ACRN-FS", "captures", false, "2026-06-13T00:01:00Z")
            .await
            .unwrap();
        let rows = list_for_account(&pool, "ACRN-FS").await.unwrap();
        assert_eq!(rows.len(), 1);
        assert!(!rows[0].auto_accept);

        upsert(&pool, "ACRN-FS", "captures", true, "2026-06-13T00:02:00Z")
            .await
            .unwrap();
        assert!(is_path_trusted(&pool, "ACRN-FS", Some("captures/x"))
            .await
            .unwrap());
        assert!(!is_path_trusted(&pool, "ACRN-FS", Some("elsewhere/x"))
            .await
            .unwrap());
        assert!(!is_path_trusted(&pool, "ACRN-FS", None).await.unwrap());

        assert!(delete(&pool, "ACRN-FS", "captures").await.unwrap());
        assert!(list_for_account(&pool, "ACRN-FS").await.unwrap().is_empty());
    }
}
