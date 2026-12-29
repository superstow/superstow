//! Note storage. Every read/update/delete takes `account_id` so the
//! WHERE clause gates on ownership — calling with the wrong `account_id`
//! returns `None` (reads) or `false` (mutations) without leaking whether
//! the note exists under a different account.

use serde::{Deserialize, Serialize};
use sqlx::{Executor, FromRow};

use crate::error::DbError;
use crate::pool::DbPool;
use crate::sql::{bind_in, placeholders};

#[derive(Debug, Clone, FromRow, Serialize, Deserialize)]
pub struct NoteRow {
    pub note_id: String,
    pub account_id: String,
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
         (note_id, account_id, created_at, updated_at, deleted_at, \
          origin_pairing_id, origin_model, origin_prompt_hint, origin_session_id) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&row.note_id)
    .bind(&row.account_id)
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

/// Permanently delete all notes whose soft-delete timestamp is older than
/// `before_when`. FK ON DELETE CASCADE drops snapshots + ops, and the
/// trigger `erase_proposals_with_note` the notes' proposals.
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
    let sql = format!(
        "SELECT * FROM notes WHERE account_id = ? AND note_id IN ({})",
        placeholders(note_ids.len())
    );
    let q = sqlx::query_as::<_, NoteRow>(&sql).bind(account_id);
    Ok(bind_in(q, note_ids).fetch_all(pool).await?)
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
}
