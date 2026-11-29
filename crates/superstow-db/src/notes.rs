//! Note storage. Every read/update/delete takes `account_id` so the
//! WHERE clause gates on ownership — calling with the wrong `account_id`
//! returns `None` (reads) or `false` (mutations) without leaking whether
//! the note exists under a different account.

use serde::{Deserialize, Serialize};
use sqlx::{Executor, FromRow};

use crate::error::DbError;
use crate::pool::DbPool;

#[derive(Debug, Clone, FromRow, Serialize, Deserialize)]
pub struct NoteRow {
    pub note_id: String,
    pub account_id: String,
    pub path: Option<String>,
    /// JSON `Frontmatter` map.
    pub frontmatter: String,
    /// JSON `NoteStructure` or NULL.
    pub structure: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    pub deleted_at: Option<String>,
    /// Agent provenance of the note's creation, set when an agent's new-note
    /// proposal is accepted: by the bridge's direct write, or by the person's
    /// accept of the note the browser made for it (which an undo of that accept
    /// takes off again). Plaintext. `None` for human-created notes. Edits carry
    /// their own provenance on the op-log.
    pub origin_pairing_id: Option<String>,
    pub origin_model: Option<String>,
    pub origin_prompt_hint: Option<String>,
    /// Opaque, agent-minted id for the run that created this note. Captured
    /// verbatim; the server never interprets it.
    pub origin_session_id: Option<String>,
}

pub async fn insert(
    executor: impl Executor<'_, Database = sqlx::Sqlite>,
    row: &NoteRow,
) -> Result<(), DbError> {
    sqlx::query(
        "INSERT INTO notes \
         (note_id, account_id, path, frontmatter, structure, \
          created_at, updated_at, deleted_at, \
          origin_pairing_id, origin_model, origin_prompt_hint, origin_session_id) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&row.note_id)
    .bind(&row.account_id)
    .bind(&row.path)
    .bind(&row.frontmatter)
    .bind(&row.structure)
    .bind(&row.created_at)
    .bind(&row.updated_at)
    .bind(&row.deleted_at)
    .bind(&row.origin_pairing_id)
    .bind(&row.origin_model)
    .bind(&row.origin_prompt_hint)
    .bind(&row.origin_session_id)
    .execute(executor)
    .await?;
    Ok(())
}

pub async fn get_by_id(
    executor: impl Executor<'_, Database = sqlx::Sqlite>,
    note_id: &str,
    account_id: &str,
) -> Result<Option<NoteRow>, DbError> {
    let row =
        sqlx::query_as::<_, NoteRow>("SELECT * FROM notes WHERE note_id = ? AND account_id = ?")
            .bind(note_id)
            .bind(account_id)
            .fetch_optional(executor)
            .await?;
    Ok(row)
}

pub async fn list_for_account(
    pool: &DbPool,
    account_id: &str,
    include_deleted: bool,
) -> Result<Vec<NoteRow>, DbError> {
    let sql = if include_deleted {
        "SELECT * FROM notes WHERE account_id = ? ORDER BY updated_at DESC"
    } else {
        "SELECT * FROM notes WHERE account_id = ? AND deleted_at IS NULL \
         ORDER BY updated_at DESC"
    };
    let rows = sqlx::query_as::<_, NoteRow>(sql)
        .bind(account_id)
        .fetch_all(pool)
        .await?;
    Ok(rows)
}

/// Permanently delete a note belonging to `account_id`. FK
/// ON DELETE CASCADE drops snapshots + ops.
pub async fn purge(
    executor: impl Executor<'_, Database = sqlx::Sqlite>,
    note_id: &str,
    account_id: &str,
) -> Result<bool, DbError> {
    let result = sqlx::query("DELETE FROM notes WHERE note_id = ? AND account_id = ?")
        .bind(note_id)
        .bind(account_id)
        .execute(executor)
        .await?;
    Ok(result.rows_affected() > 0)
}

/// Permanently delete all notes whose soft-delete timestamp is older than
/// `before_when`. FK ON DELETE CASCADE drops snapshots + ops.
pub async fn purge_expired(
    executor: impl Executor<'_, Database = sqlx::Sqlite>,
    before_when: &str,
) -> Result<u64, DbError> {
    let result = sqlx::query("DELETE FROM notes WHERE deleted_at IS NOT NULL AND deleted_at < ?")
        .bind(before_when)
        .execute(executor)
        .await?;
    Ok(result.rows_affected())
}

/// Apply a metadata patch with optimistic concurrency. Each `Some`
/// field in `patch` becomes a SET clause; absent fields are left alone.
/// `expected_updated_at` must match the note's current `updated_at` —
/// concurrent writers collide and one of them gets `false`, signalling
/// the server to return 409.
#[derive(Debug, Default, Clone)]
pub struct MetadataPatch<'a> {
    /// Outer `Some` = "change this field"; inner `Option` = the new
    /// value (which may be `None` to set the column NULL).
    pub path: Option<Option<&'a str>>,
    pub frontmatter: Option<&'a str>,
    pub structure: Option<Option<&'a str>>,
}

pub async fn update_metadata(
    pool: &DbPool,
    note_id: &str,
    account_id: &str,
    expected_updated_at: &str,
    new_updated_at: &str,
    patch: &MetadataPatch<'_>,
) -> Result<bool, DbError> {
    // Build the SET clause dynamically. We still use bound parameters, so
    // there's no injection vector — only the column-name fragment varies.
    let mut sets: Vec<&'static str> = Vec::with_capacity(5);
    if patch.path.is_some() {
        sets.push("path = ?");
    }
    if patch.frontmatter.is_some() {
        sets.push("frontmatter = ?");
    }
    if patch.structure.is_some() {
        sets.push("structure = ?");
    }
    sets.push("updated_at = ?");

    let sql = format!(
        "UPDATE notes SET {} WHERE note_id = ? AND account_id = ? AND updated_at = ?",
        sets.join(", ")
    );

    let mut query = sqlx::query(&sql);
    if let Some(p) = patch.path {
        query = query.bind(p);
    }
    if let Some(f) = patch.frontmatter {
        query = query.bind(f);
    }
    if let Some(s) = patch.structure {
        query = query.bind(s);
    }
    query = query
        .bind(new_updated_at)
        .bind(note_id)
        .bind(account_id)
        .bind(expected_updated_at);

    let result = query.execute(pool).await?;
    Ok(result.rows_affected() > 0)
}

/// Who made a note, as the `origin_*` columns hold it: an agent's pairing and
/// what it said about the run. Borrowed, so a proposal's own fields can be
/// passed without copying them.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct NoteOrigin<'a> {
    pub pairing_id: &'a str,
    pub model: Option<&'a str>,
    pub prompt_hint: Option<&'a str>,
    pub session_id: Option<&'a str>,
}

/// Record `origin` on a note that has none. Returns false, changing nothing,
/// when the note is not this account's or already has an origin: an origin is
/// written once, never replaced.
pub async fn set_origin_if_unset(
    executor: impl Executor<'_, Database = sqlx::Sqlite>,
    note_id: &str,
    account_id: &str,
    origin: &NoteOrigin<'_>,
) -> Result<bool, DbError> {
    let result = sqlx::query(
        "UPDATE notes SET origin_pairing_id = ?, origin_model = ?, origin_prompt_hint = ?, \
         origin_session_id = ? \
         WHERE note_id = ? AND account_id = ? AND origin_pairing_id IS NULL",
    )
    .bind(origin.pairing_id)
    .bind(origin.model)
    .bind(origin.prompt_hint)
    .bind(origin.session_id)
    .bind(note_id)
    .bind(account_id)
    .execute(executor)
    .await?;
    Ok(result.rows_affected() > 0)
}

/// Take a note's origin off, only when it is exactly `origin` (`IS` compares
/// the optional columns NULL-safely). Returns whether it was cleared.
pub async fn clear_origin_if(
    executor: impl Executor<'_, Database = sqlx::Sqlite>,
    note_id: &str,
    account_id: &str,
    origin: &NoteOrigin<'_>,
) -> Result<bool, DbError> {
    let result = sqlx::query(
        "UPDATE notes SET origin_pairing_id = NULL, origin_model = NULL, \
         origin_prompt_hint = NULL, origin_session_id = NULL \
         WHERE note_id = ? AND account_id = ? AND origin_pairing_id = ? \
         AND origin_model IS ? AND origin_prompt_hint IS ? AND origin_session_id IS ?",
    )
    .bind(note_id)
    .bind(account_id)
    .bind(origin.pairing_id)
    .bind(origin.model)
    .bind(origin.prompt_hint)
    .bind(origin.session_id)
    .execute(executor)
    .await?;
    Ok(result.rows_affected() > 0)
}

/// Bump only `updated_at` — used after a new snapshot/op batch lands.
pub async fn touch_updated_at(
    executor: impl Executor<'_, Database = sqlx::Sqlite>,
    note_id: &str,
    account_id: &str,
    when: &str,
) -> Result<bool, DbError> {
    let result =
        sqlx::query("UPDATE notes SET updated_at = ? WHERE note_id = ? AND account_id = ?")
            .bind(when)
            .bind(note_id)
            .bind(account_id)
            .execute(executor)
            .await?;
    Ok(result.rows_affected() > 0)
}

/// Fetch multiple notes by ID in a single query. Only returns rows that
/// belong to `account_id` — cross-account IDs are silently omitted.
pub async fn get_by_ids_for_account(
    pool: &DbPool,
    note_ids: &[&str],
    account_id: &str,
) -> Result<Vec<NoteRow>, DbError> {
    if note_ids.is_empty() {
        return Ok(vec![]);
    }
    let placeholders = note_ids.iter().map(|_| "?").collect::<Vec<_>>().join(", ");
    let sql = format!("SELECT * FROM notes WHERE account_id = ? AND note_id IN ({placeholders})");
    let mut q = sqlx::query_as::<_, NoteRow>(&sql).bind(account_id);
    for id in note_ids {
        q = q.bind(*id);
    }
    Ok(q.fetch_all(pool).await?)
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::accounts::{self, tests::sample as account_sample};
    use crate::pool::test_pool;

    pub(crate) fn note_sample(note_id: &str, account_id: &str) -> NoteRow {
        NoteRow {
            note_id: note_id.into(),
            account_id: account_id.into(),
            path: Some("captures/2026-05-23".into()),
            frontmatter: r#"{"captured_at":"2026-05-23"}"#.into(),
            structure: None,
            created_at: "2026-05-23T00:00:00Z".into(),
            updated_at: "2026-05-23T00:00:00Z".into(),
            deleted_at: None,
            origin_pairing_id: None,
            origin_model: None,
            origin_prompt_hint: None,
            origin_session_id: None,
        }
    }

    pub(crate) async fn pool_with_account(account_id: &str) -> DbPool {
        let pool = test_pool().await;
        accounts::insert(&pool, &account_sample(account_id))
            .await
            .unwrap();
        pool
    }

    pub(crate) async fn pool_with_two_accounts() -> DbPool {
        let pool = test_pool().await;
        accounts::insert(&pool, &account_sample("ACRN-OWN"))
            .await
            .unwrap();
        accounts::insert(&pool, &account_sample("ACRN-OTHER"))
            .await
            .unwrap();
        pool
    }

    #[tokio::test]
    async fn insert_and_get() {
        let pool = pool_with_account("ACRN-NOTE").await;
        let row = note_sample("note_aaa", "ACRN-NOTE");
        insert(&pool, &row).await.unwrap();
        let got = get_by_id(&pool, "note_aaa", "ACRN-NOTE")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(got.note_id, "note_aaa");
    }

    #[tokio::test]
    async fn get_returns_none_for_wrong_owner() {
        let pool = pool_with_two_accounts().await;
        insert(&pool, &note_sample("note_o", "ACRN-OWN"))
            .await
            .unwrap();
        assert!(get_by_id(&pool, "note_o", "ACRN-OTHER")
            .await
            .unwrap()
            .is_none());
    }

    #[tokio::test]
    async fn list_excludes_deleted_by_default() {
        let pool = pool_with_account("ACRN-LIST").await;
        let mut a = note_sample("note_a", "ACRN-LIST");
        let mut b = note_sample("note_b", "ACRN-LIST");
        b.deleted_at = Some("2026-05-23T01:00:00Z".into());
        a.updated_at = "2026-05-23T02:00:00Z".into();
        insert(&pool, &a).await.unwrap();
        insert(&pool, &b).await.unwrap();

        let active = list_for_account(&pool, "ACRN-LIST", false).await.unwrap();
        assert_eq!(active.len(), 1);
        assert_eq!(active[0].note_id, "note_a");

        let all = list_for_account(&pool, "ACRN-LIST", true).await.unwrap();
        assert_eq!(all.len(), 2);
    }

    #[tokio::test]
    async fn purge_expired_only_removes_old_trash() {
        let pool = pool_with_account("ACRN-NPE").await;
        let mut old = note_sample("old", "ACRN-NPE");
        old.deleted_at = Some("2026-06-01T00:00:00Z".into());
        let mut recent = note_sample("recent", "ACRN-NPE");
        recent.deleted_at = Some("2026-06-13T00:00:00Z".into());
        let live = note_sample("live", "ACRN-NPE");

        insert(&pool, &old).await.unwrap();
        insert(&pool, &recent).await.unwrap();
        insert(&pool, &live).await.unwrap();

        let purged = purge_expired(&pool, "2026-06-07T00:00:00Z").await.unwrap();
        assert_eq!(purged, 1);

        let remaining = list_for_account(&pool, "ACRN-NPE", true).await.unwrap();
        assert_eq!(remaining.len(), 2);
        assert!(remaining.iter().all(|n| n.note_id != "old"));
    }

    #[tokio::test]
    async fn update_metadata_with_matching_token() {
        let pool = pool_with_account("ACRN-META").await;
        insert(&pool, &note_sample("note_m", "ACRN-META"))
            .await
            .unwrap();

        let applied = update_metadata(
            &pool,
            "note_m",
            "ACRN-META",
            "2026-05-23T00:00:00Z",
            "2026-05-23T05:00:00Z",
            &MetadataPatch {
                path: Some(Some("decisions/foo")),
                frontmatter: Some(r#"{"status":"accepted"}"#),
                structure: None,
            },
        )
        .await
        .unwrap();
        assert!(applied);

        let got = get_by_id(&pool, "note_m", "ACRN-META")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(got.path.as_deref(), Some("decisions/foo"));
        assert_eq!(got.frontmatter, r#"{"status":"accepted"}"#);
    }

    #[tokio::test]
    async fn update_metadata_rejects_stale_token() {
        let pool = pool_with_account("ACRN-STAL").await;
        insert(&pool, &note_sample("note_s", "ACRN-STAL"))
            .await
            .unwrap();

        let applied = update_metadata(
            &pool,
            "note_s",
            "ACRN-STAL",
            "2099-01-01T00:00:00Z", // wrong expected timestamp
            "2026-05-23T05:00:00Z",
            &MetadataPatch {
                frontmatter: Some(r#"{"status":"stale"}"#),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert!(!applied);
        // Note still has its original frontmatter.
        let got = get_by_id(&pool, "note_s", "ACRN-STAL")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(got.frontmatter, r#"{"captured_at":"2026-05-23"}"#);
    }

    #[tokio::test]
    async fn update_metadata_path_to_null() {
        let pool = pool_with_account("ACRN-NULP").await;
        insert(&pool, &note_sample("note_n", "ACRN-NULP"))
            .await
            .unwrap();
        update_metadata(
            &pool,
            "note_n",
            "ACRN-NULP",
            "2026-05-23T00:00:00Z",
            "2026-05-23T05:00:00Z",
            &MetadataPatch {
                path: Some(None),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        let got = get_by_id(&pool, "note_n", "ACRN-NULP")
            .await
            .unwrap()
            .unwrap();
        assert!(got.path.is_none());
    }
}
