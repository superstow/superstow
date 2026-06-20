//! Folder-to-project bindings. A binding promotes a folder to a `type: project`
//! note: notes under the folder belong to that project by default. Membership
//! is derived (never written into a note's frontmatter), so reassigning a
//! folder is a single row and a note keeps living where its folder puts it.
//!
//! Folder paths and note ids are plaintext server-side (the `notes.path` column
//! is not encrypted), so this is a plain indexed lookup. Matching is
//! longest-prefix: a row on `team/beta` overrides one on `team` for a note at
//! `team/beta/x`.

use serde::{Deserialize, Serialize};
use sqlx::FromRow;

use crate::error::DbError;
use crate::pool::DbPool;

#[derive(Debug, Clone, FromRow, Serialize, Deserialize)]
pub struct FolderProjectRow {
    pub account_id: String,
    pub folder_path: String,
    pub project_note_id: String,
    pub created_at: String,
    pub updated_at: String,
}

/// Create or update a folder's project binding. Keyed on
/// `(account_id, folder_path)`.
pub async fn upsert(
    pool: &DbPool,
    account_id: &str,
    folder_path: &str,
    project_note_id: &str,
    now: &str,
) -> Result<(), DbError> {
    sqlx::query(
        "INSERT INTO folder_projects (account_id, folder_path, project_note_id, created_at, updated_at) \
         VALUES (?, ?, ?, ?, ?) \
         ON CONFLICT(account_id, folder_path) \
         DO UPDATE SET project_note_id = excluded.project_note_id, updated_at = excluded.updated_at",
    )
    .bind(account_id)
    .bind(folder_path)
    .bind(project_note_id)
    .bind(now)
    .bind(now)
    .execute(pool)
    .await?;
    Ok(())
}

/// Remove a folder's project binding. Returns `true` if a row was deleted.
pub async fn delete(pool: &DbPool, account_id: &str, folder_path: &str) -> Result<bool, DbError> {
    let result =
        sqlx::query("DELETE FROM folder_projects WHERE account_id = ? AND folder_path = ?")
            .bind(account_id)
            .bind(folder_path)
            .execute(pool)
            .await?;
    Ok(result.rows_affected() > 0)
}

/// All project bindings for an account, ordered by path.
pub async fn list_for_account(
    pool: &DbPool,
    account_id: &str,
) -> Result<Vec<FolderProjectRow>, DbError> {
    let rows = sqlx::query_as::<_, FolderProjectRow>(
        "SELECT * FROM folder_projects WHERE account_id = ? ORDER BY folder_path",
    )
    .bind(account_id)
    .fetch_all(pool)
    .await?;
    Ok(rows)
}

/// The project a note at `path` belongs to by folder binding, or `None`.
///
/// A `None` path (unfiled note) has no binding. Matching is longest-prefix over
/// the path's folder ancestry: `team/beta/x` resolves to the binding on
/// `team/beta` if present, else the one on `team`. The lookup loads the
/// account's bindings once and matches in memory (an account has at most a
/// handful of promoted folders). This is the server-side analog of the
/// client's effective-project resolver; an explicit `frontmatter.project`
/// override is applied by the caller, not here.
pub async fn project_for_path(
    pool: &DbPool,
    account_id: &str,
    path: Option<&str>,
) -> Result<Option<String>, DbError> {
    let Some(path) = path else {
        return Ok(None);
    };
    let rows: Vec<(String, String)> = sqlx::query_as(
        "SELECT folder_path, project_note_id FROM folder_projects WHERE account_id = ?",
    )
    .bind(account_id)
    .fetch_all(pool)
    .await?;
    Ok(longest_prefix_project(path, &rows).map(str::to_string))
}

/// Pure longest-prefix resolver (extracted for unit testing). Among the
/// bindings whose `folder_path` is `path` itself or a boundary-aligned prefix
/// of it (so `team` covers `team/x` but not `teamwork/x`), return the project of
/// the longest matching folder.
fn longest_prefix_project<'a>(path: &str, bindings: &'a [(String, String)]) -> Option<&'a str> {
    let mut best: Option<&'a (String, String)> = None;
    for binding in bindings {
        let folder = binding.0.as_str();
        let matches = path == folder
            || path
                .strip_prefix(folder)
                .is_some_and(|rest| rest.starts_with('/'));
        if !matches {
            continue;
        }
        match best {
            Some(b) if folder.len() <= b.0.len() => {}
            _ => best = Some(binding),
        }
    }
    best.map(|b| b.1.as_str())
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

    /// A project note must exist for the FK; insert a bare one.
    async fn insert_project(pool: &DbPool, account_id: &str, note_id: &str) {
        sqlx::query(
            "INSERT INTO notes (note_id, account_id, type, title_ciphertext, created_at, updated_at) \
             VALUES (?, ?, 'project', '', '2026-06-13T00:00:00Z', '2026-06-13T00:00:00Z')",
        )
        .bind(note_id)
        .bind(account_id)
        .execute(pool)
        .await
        .unwrap();
    }

    #[test]
    fn longest_prefix_semantics() {
        let bindings = vec![
            ("team".to_string(), "P_TEAM".to_string()),
            ("team/beta".to_string(), "P_BETA".to_string()),
        ];
        // Longest matching prefix wins.
        assert_eq!(
            longest_prefix_project("team/beta/x", &bindings),
            Some("P_BETA")
        );
        assert_eq!(
            longest_prefix_project("team/other/x", &bindings),
            Some("P_TEAM")
        );
        assert_eq!(longest_prefix_project("team", &bindings), Some("P_TEAM"));
        // Sibling sharing a prefix string is not a match.
        assert_eq!(longest_prefix_project("teamwork/x", &bindings), None);
        assert_eq!(longest_prefix_project("other/x", &bindings), None);
    }

    #[tokio::test]
    async fn upsert_list_resolve_delete_roundtrip() {
        let pool = pool_with_account("ACRN-FP").await;
        insert_project(&pool, "ACRN-FP", "P_TEAM").await;
        insert_project(&pool, "ACRN-FP", "P_BETA").await;

        upsert(&pool, "ACRN-FP", "team", "P_TEAM", "2026-06-13T00:00:00Z")
            .await
            .unwrap();
        // Reassign a nested folder to its own project.
        upsert(
            &pool,
            "ACRN-FP",
            "team/beta",
            "P_BETA",
            "2026-06-13T00:01:00Z",
        )
        .await
        .unwrap();

        let rows = list_for_account(&pool, "ACRN-FP").await.unwrap();
        assert_eq!(rows.len(), 2);

        assert_eq!(
            project_for_path(&pool, "ACRN-FP", Some("team/beta/note"))
                .await
                .unwrap()
                .as_deref(),
            Some("P_BETA")
        );
        assert_eq!(
            project_for_path(&pool, "ACRN-FP", Some("team/specs/x"))
                .await
                .unwrap()
                .as_deref(),
            Some("P_TEAM")
        );
        assert_eq!(
            project_for_path(&pool, "ACRN-FP", Some("elsewhere/x"))
                .await
                .unwrap(),
            None
        );
        assert_eq!(
            project_for_path(&pool, "ACRN-FP", None).await.unwrap(),
            None
        );

        // Upsert flips the binding's target without duplicating the row.
        upsert(&pool, "ACRN-FP", "team", "P_BETA", "2026-06-13T00:02:00Z")
            .await
            .unwrap();
        assert_eq!(list_for_account(&pool, "ACRN-FP").await.unwrap().len(), 2);

        assert!(delete(&pool, "ACRN-FP", "team/beta").await.unwrap());
        assert!(!delete(&pool, "ACRN-FP", "team/beta").await.unwrap());
        assert_eq!(list_for_account(&pool, "ACRN-FP").await.unwrap().len(), 1);
    }

    #[tokio::test]
    async fn binding_drops_when_project_note_is_purged() {
        let pool = pool_with_account("ACRN-FP2").await;
        insert_project(&pool, "ACRN-FP2", "P1").await;
        upsert(&pool, "ACRN-FP2", "team", "P1", "2026-06-13T00:00:00Z")
            .await
            .unwrap();
        // Hard-deleting the project note cascades to its bindings.
        sqlx::query("DELETE FROM notes WHERE note_id = 'P1'")
            .execute(&pool)
            .await
            .unwrap();
        assert!(list_for_account(&pool, "ACRN-FP2")
            .await
            .unwrap()
            .is_empty());
    }
}
