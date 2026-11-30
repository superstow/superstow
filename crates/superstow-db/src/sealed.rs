//! Sealed note metadata and sealed vault documents.
//!
//! The web app seals each note's path, frontmatter and structure into one blob
//! (`notes.meta`), and keeps its declared folders and access rules in sealed
//! per-account documents (`vault_docs`). The server stores those blobs and
//! cannot read them. What it can see, and needs, is a version counter on each
//! (so two tabs cannot silently overwrite each other) and each note's effective
//! agent access level.
//!
//! Every write here names the version it read. A stale version changes nothing
//! and reports a conflict; the caller re-reads and tries again.

use serde::{Deserialize, Serialize};
use sqlx::{Executor, FromRow, Sqlite, SqliteConnection};

use crate::error::DbError;
use crate::folder_settings::Access;
use crate::pool::DbPool;
use crate::sql::{bind_in, placeholders, MAX_IN_LIST};

/// A note as the web app sees it: ids, times and sealed bytes, never a path.
#[derive(Debug, Clone, FromRow, Serialize, Deserialize)]
pub struct SealedNoteRow {
    pub note_id: String,
    pub meta: Option<String>,
    pub meta_version: i64,
    pub access: String,
    /// Which key sealed the head and `meta`: 0 the content key, n shared key vn.
    pub seal_key: i64,
    pub created_at: String,
    pub updated_at: String,
    pub deleted_at: Option<String>,
    pub origin_pairing_id: Option<String>,
    pub origin_model: Option<String>,
    pub origin_prompt_hint: Option<String>,
    pub origin_session_id: Option<String>,
    /// The note's head snapshot (the newest), or none for a placeholder with
    /// no body. A client holding a body knows it is current while this holds.
    pub head_snapshot_id: Option<String>,
    /// Whether the browser has confirmed the note's level against its sealed
    /// path (see migration `035_note_level_confirmed.sql`).
    pub level_confirmed: bool,
}

/// The notes a bridge may see: live, readable by agents, sealed under a shared
/// key. Anything else never leaves the server through the bridge routes.
pub async fn list_shared_notes(
    pool: &DbPool,
    account_id: &str,
) -> Result<Vec<SealedNoteRow>, DbError> {
    let sql = format!(
        "SELECT {SEALED_COLUMNS} FROM notes WHERE account_id = ? AND deleted_at IS NULL \
         AND access IN ('shared', 'trusted') AND seal_key > 0 ORDER BY updated_at DESC"
    );
    Ok(sqlx::query_as::<_, SealedNoteRow>(&sql)
        .bind(account_id)
        .fetch_all(pool)
        .await?)
}

const SEALED_COLUMNS: &str = concat!(
    "note_id, meta, meta_version, access, seal_key, created_at, updated_at, \
     deleted_at, origin_pairing_id, origin_model, origin_prompt_hint, origin_session_id, \
     (SELECT s.snapshot_id FROM snapshots s WHERE s.note_id = notes.note_id ",
    head_first!("s"),
    ") AS head_snapshot_id, level_confirmed"
);

/// How many live notes are sealed under a shared key other than `version`: a
/// rotation to `version` leaves none behind.
pub async fn count_shared_not_under(
    executor: impl Executor<'_, Database = Sqlite>,
    account_id: &str,
    version: i64,
) -> Result<i64, DbError> {
    let (left,): (i64,) = sqlx::query_as(
        "SELECT count(*) FROM notes WHERE account_id = ? AND deleted_at IS NULL \
         AND seal_key > 0 AND seal_key <> ?",
    )
    .bind(account_id)
    .bind(version)
    .fetch_one(executor)
    .await?;
    Ok(left)
}

/// Live notes among `ids` whose key does not fit their level: a private note
/// must be under the content key (0), and a shared or trusted one under the
/// account's current shared key. Holding this per batch is what lets the
/// bridge routes trust the column.
pub async fn keys_out_of_step(
    conn: &mut SqliteConnection,
    account_id: &str,
    ids: &[&str],
) -> Result<Vec<String>, DbError> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let version = crate::bridges::shared_key_version(&mut *conn, account_id).await?;
    let mut out = Vec::new();
    for chunk in ids.chunks(MAX_IN_LIST) {
        let sql = format!(
            "SELECT note_id FROM notes WHERE account_id = ? AND deleted_at IS NULL \
             AND note_id IN ({}) \
             AND ((access = 'private' AND seal_key <> 0) \
               OR (access <> 'private' AND seal_key <> ?))",
            placeholders(chunk.len())
        );
        let q = sqlx::query_as::<_, (String,)>(&sql).bind(account_id);
        let rows = bind_in(q, chunk)
            .bind(version)
            .fetch_all(&mut *conn)
            .await?;
        out.extend(rows.into_iter().map(|(id,)| id));
    }
    Ok(out)
}

pub async fn list_notes(
    pool: &DbPool,
    account_id: &str,
    include_deleted: bool,
) -> Result<Vec<SealedNoteRow>, DbError> {
    let filter = if include_deleted {
        ""
    } else {
        " AND deleted_at IS NULL"
    };
    let sql = format!(
        "SELECT {SEALED_COLUMNS} FROM notes WHERE account_id = ?{filter} ORDER BY updated_at DESC"
    );
    Ok(sqlx::query_as::<_, SealedNoteRow>(&sql)
        .bind(account_id)
        .fetch_all(pool)
        .await?)
}

pub async fn get_note(
    executor: impl Executor<'_, Database = Sqlite>,
    account_id: &str,
    note_id: &str,
) -> Result<Option<SealedNoteRow>, DbError> {
    let sql = format!("SELECT {SEALED_COLUMNS} FROM notes WHERE account_id = ? AND note_id = ?");
    Ok(sqlx::query_as::<_, SealedNoteRow>(&sql)
        .bind(account_id)
        .bind(note_id)
        .fetch_optional(executor)
        .await?)
}

/// Mark whether the browser has confirmed a note's level (see migration
/// `035_note_level_confirmed.sql`).
pub async fn set_level_confirmed(
    executor: impl Executor<'_, Database = Sqlite>,
    account_id: &str,
    note_id: &str,
    confirmed: bool,
) -> Result<(), DbError> {
    sqlx::query("UPDATE notes SET level_confirmed = ? WHERE account_id = ? AND note_id = ?")
        .bind(i64::from(confirmed))
        .bind(account_id)
        .bind(note_id)
        .execute(executor)
        .await?;
    Ok(())
}

/// Whether the browser has confirmed this note's level. A missing note is
/// not confirmed.
pub async fn level_confirmed(
    executor: impl Executor<'_, Database = Sqlite>,
    account_id: &str,
    note_id: &str,
) -> Result<bool, DbError> {
    let row: Option<(i64,)> =
        sqlx::query_as("SELECT level_confirmed FROM notes WHERE account_id = ? AND note_id = ?")
            .bind(account_id)
            .bind(note_id)
            .fetch_optional(executor)
            .await?;
    Ok(row.is_some_and(|(c,)| c != 0))
}

/// What one versioned write to a note changes. Absent fields are left alone.
#[derive(Debug, Clone, Default)]
pub struct NoteChange<'a> {
    pub meta: Option<&'a str>,
    pub access: Option<Access>,
    /// `Some(true)` moves the note to the trash, `Some(false)` restores it.
    pub trashed: Option<bool>,
    /// The key the note is now sealed under (see [`SealedNoteRow::seal_key`]).
    pub seal_key: Option<i64>,
}

/// Apply one change to a live or trashed note if its version still matches.
///
/// Returns the new version, or `None` when the note does not exist under this
/// account or its version has moved on (the caller cannot tell those apart
/// from here and does not need to: both mean "re-read").
///
/// Writing `meta` clears the plaintext columns, so a note that has been
/// sealed once never carries a readable path again.
pub async fn update_note(
    executor: impl Executor<'_, Database = Sqlite>,
    account_id: &str,
    note_id: &str,
    expected_version: i64,
    change: &NoteChange<'_>,
    now: &str,
) -> Result<Option<i64>, DbError> {
    write_note(
        executor,
        account_id,
        note_id,
        expected_version,
        change,
        now,
        true,
    )
    .await
}

/// `update_note` for a rotation: the note moves to the next key and nothing about
/// it changed, so `updated_at` stays. A proposal waiting on the note can still land.
pub async fn reseal_note(
    executor: impl Executor<'_, Database = Sqlite>,
    account_id: &str,
    note_id: &str,
    expected_version: i64,
    change: &NoteChange<'_>,
    now: &str,
) -> Result<Option<i64>, DbError> {
    write_note(
        executor,
        account_id,
        note_id,
        expected_version,
        change,
        now,
        false,
    )
    .await
}

async fn write_note(
    executor: impl Executor<'_, Database = Sqlite>,
    account_id: &str,
    note_id: &str,
    expected_version: i64,
    change: &NoteChange<'_>,
    now: &str,
    moves_time: bool,
) -> Result<Option<i64>, DbError> {
    let trashed = change.trashed.map(i64::from);
    let row: Option<(i64,)> = sqlx::query_as(
        "UPDATE notes SET \
           meta = COALESCE(?1, meta), \
           path = CASE WHEN ?1 IS NULL THEN path ELSE NULL END, \
           frontmatter = CASE WHEN ?1 IS NULL THEN frontmatter ELSE '{}' END, \
           structure = CASE WHEN ?1 IS NULL THEN structure ELSE NULL END, \
           access = COALESCE(?2, access), \
           deleted_at = CASE ?3 WHEN 1 THEN COALESCE(deleted_at, ?4) WHEN 0 THEN NULL \
                        ELSE deleted_at END, \
           updated_at = CASE WHEN ?1 IS NULL OR NOT ?9 THEN updated_at ELSE ?4 END, \
           meta_version = meta_version + 1, \
           seal_key = COALESCE(?8, seal_key) \
         WHERE account_id = ?5 AND note_id = ?6 AND meta_version = ?7 \
         RETURNING meta_version",
    )
    .bind(change.meta)
    .bind(change.access.map(Access::as_str))
    .bind(trashed)
    .bind(now)
    .bind(account_id)
    .bind(note_id)
    .bind(expected_version)
    .bind(change.seal_key)
    .bind(moves_time)
    .fetch_optional(executor)
    .await?;
    Ok(row.map(|(v,)| v))
}

/// Permanently delete a note if its version still matches. FK cascades drop
/// its snapshots and ops. Returns whether a row went.
pub async fn purge_note(
    executor: impl Executor<'_, Database = Sqlite>,
    account_id: &str,
    note_id: &str,
    expected_version: i64,
) -> Result<bool, DbError> {
    let result =
        sqlx::query("DELETE FROM notes WHERE account_id = ? AND note_id = ? AND meta_version = ?")
            .bind(account_id)
            .bind(note_id)
            .bind(expected_version)
            .execute(executor)
            .await?;
    Ok(result.rows_affected() > 0)
}

/* ─────────────────────────────── documents ─────────────────────────────── */

/// The sealed documents an account may hold. A closed set, so the table
/// cannot become a general-purpose store anyone with a session can fill.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DocName {
    Folders,
    AccessRules,
    /// The rules on shared and trusted folders, sealed under the shared key so
    /// a bridge can tell where a new note may land without review.
    SharedRules,
    /// The bridges this account approved (their public keys) and the highest
    /// shared key version seen, sealed under the content key, so a server
    /// cannot slip in a key of its own or roll the version back.
    Bridges,
}

impl DocName {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Folders => "folders",
            Self::AccessRules => "access_rules",
            Self::SharedRules => "shared_rules",
            Self::Bridges => "bridges",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "folders" => Some(Self::Folders),
            "access_rules" => Some(Self::AccessRules),
            "shared_rules" => Some(Self::SharedRules),
            "bridges" => Some(Self::Bridges),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, FromRow, Serialize, Deserialize)]
pub struct VaultDocRow {
    pub name: String,
    pub payload: String,
    pub version: i64,
    pub updated_at: String,
}

pub async fn list_docs(pool: &DbPool, account_id: &str) -> Result<Vec<VaultDocRow>, DbError> {
    Ok(sqlx::query_as::<_, VaultDocRow>(
        "SELECT name, payload, version, updated_at FROM vault_docs \
         WHERE account_id = ? ORDER BY name",
    )
    .bind(account_id)
    .fetch_all(pool)
    .await?)
}

/// Whether a document is still at `expected_version` (0 = absent). Used to
/// assert that a write was planned against the current rules, without
/// rewriting them.
pub async fn doc_version_is(
    executor: impl Executor<'_, Database = Sqlite>,
    account_id: &str,
    name: DocName,
    expected_version: i64,
) -> Result<bool, DbError> {
    let row: Option<(i64,)> =
        sqlx::query_as("SELECT version FROM vault_docs WHERE account_id = ? AND name = ?")
            .bind(account_id)
            .bind(name.as_str())
            .fetch_optional(executor)
            .await?;
    Ok(row.map_or(0, |(v,)| v) == expected_version)
}

/// Write a document if its version still matches. Version `0` means "I read
/// that it does not exist yet", and creates it at version 1. Returns the new
/// version, or `None` on a stale version.
pub async fn put_doc(
    executor: impl Executor<'_, Database = Sqlite>,
    account_id: &str,
    name: DocName,
    payload: &str,
    expected_version: i64,
    now: &str,
) -> Result<Option<i64>, DbError> {
    // One statement either way, so the check and the write cannot be split by
    // another writer. The insert's conflict clause is the version check for an
    // existing row; a row that exists cannot be "created" at version 0, and
    // one that does not cannot be "updated" from any other version.
    let row: Option<(i64,)> = if expected_version == 0 {
        sqlx::query_as(
            "INSERT INTO vault_docs (account_id, name, payload, version, updated_at) \
             VALUES (?, ?, ?, 1, ?) \
             ON CONFLICT (account_id, name) DO NOTHING \
             RETURNING version",
        )
        .bind(account_id)
        .bind(name.as_str())
        .bind(payload)
        .bind(now)
        .fetch_optional(executor)
        .await?
    } else {
        sqlx::query_as(
            "UPDATE vault_docs SET payload = ?, version = version + 1, updated_at = ? \
             WHERE account_id = ? AND name = ? AND version = ? \
             RETURNING version",
        )
        .bind(payload)
        .bind(now)
        .bind(account_id)
        .bind(name.as_str())
        .bind(expected_version)
        .fetch_optional(executor)
        .await?
    };
    Ok(row.map(|(v,)| v))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::accounts::{self, tests::sample as account_sample};
    use crate::notes::{
        self,
        tests::{note_sample, pool_with_account},
    };

    async fn setup() -> DbPool {
        let pool = pool_with_account("acct").await;
        let mut note = note_sample("n1", "acct");
        note.path = Some("work/plan".into());
        note.structure = Some("{}".into());
        notes::insert(&pool, &note).await.unwrap();
        pool
    }

    #[tokio::test]
    async fn writing_meta_clears_the_plaintext_and_bumps_the_version() {
        let pool = setup().await;
        let change = NoteChange {
            meta: Some("sealed"),
            ..Default::default()
        };
        let v = update_note(&pool, "acct", "n1", 0, &change, "t1")
            .await
            .unwrap();
        assert_eq!(v, Some(1));

        let legacy: (Option<String>, String, Option<String>) =
            sqlx::query_as("SELECT path, frontmatter, structure FROM notes WHERE note_id = 'n1'")
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(legacy, (None, "{}".to_string(), None));
    }

    #[tokio::test]
    async fn a_stale_version_changes_nothing() {
        let pool = setup().await;
        let change = NoteChange {
            access: Some(Access::Shared),
            ..Default::default()
        };
        assert_eq!(
            update_note(&pool, "acct", "n1", 0, &change, "t1")
                .await
                .unwrap(),
            Some(1)
        );
        // A second writer that also read version 0.
        let other = NoteChange {
            access: Some(Access::Trusted),
            ..Default::default()
        };
        assert_eq!(
            update_note(&pool, "acct", "n1", 0, &other, "t2")
                .await
                .unwrap(),
            None
        );
        let row = get_note(&pool, "acct", "n1").await.unwrap().unwrap();
        assert_eq!(row.access, "shared");
        assert_eq!(row.meta_version, 1);
    }

    #[tokio::test]
    async fn another_account_cannot_touch_the_note() {
        let pool = setup().await;
        accounts::insert(&pool, &account_sample("other"))
            .await
            .unwrap();
        let change = NoteChange {
            trashed: Some(true),
            ..Default::default()
        };
        assert_eq!(
            update_note(&pool, "other", "n1", 0, &change, "t1")
                .await
                .unwrap(),
            None
        );
        assert!(!purge_note(&pool, "other", "n1", 0).await.unwrap());
        assert!(get_note(&pool, "other", "n1").await.unwrap().is_none());
    }

    #[tokio::test]
    async fn trash_keeps_its_first_time_and_restore_clears_it() {
        let pool = setup().await;
        let trash = NoteChange {
            trashed: Some(true),
            ..Default::default()
        };
        update_note(&pool, "acct", "n1", 0, &trash, "t1")
            .await
            .unwrap();
        // Trashing again (say, its folder is deleted later) keeps the first time,
        // so the retention clock does not restart.
        update_note(&pool, "acct", "n1", 1, &trash, "t2")
            .await
            .unwrap();
        let row = get_note(&pool, "acct", "n1").await.unwrap().unwrap();
        assert_eq!(row.deleted_at.as_deref(), Some("t1"));

        let restore = NoteChange {
            trashed: Some(false),
            ..Default::default()
        };
        update_note(&pool, "acct", "n1", 2, &restore, "t3")
            .await
            .unwrap();
        let row = get_note(&pool, "acct", "n1").await.unwrap().unwrap();
        assert!(row.deleted_at.is_none());
    }

    #[tokio::test]
    async fn documents_are_created_at_version_zero_and_versioned_after() {
        let pool = setup().await;
        let name = DocName::Folders;
        assert_eq!(
            put_doc(&pool, "acct", name, "a", 0, "t1").await.unwrap(),
            Some(1)
        );
        // Creating it again is stale: it exists now.
        assert_eq!(
            put_doc(&pool, "acct", name, "b", 0, "t2").await.unwrap(),
            None
        );
        assert_eq!(
            put_doc(&pool, "acct", name, "c", 1, "t3").await.unwrap(),
            Some(2)
        );
        assert_eq!(
            put_doc(&pool, "acct", name, "d", 1, "t4").await.unwrap(),
            None
        );
        let docs = list_docs(&pool, "acct").await.unwrap();
        assert_eq!(docs.len(), 1);
        assert_eq!((docs[0].payload.as_str(), docs[0].version), ("c", 2));
    }

    #[test]
    fn only_the_known_documents_parse() {
        assert_eq!(DocName::parse("folders"), Some(DocName::Folders));
        assert_eq!(DocName::parse("access_rules"), Some(DocName::AccessRules));
        assert_eq!(DocName::parse("anything_else"), None);
    }

    /// Migration 036, run against the notes table as 035 left it: a note a
    /// bridge filed before 035 and still listed trusted was marked confirmed
    /// by it, and is held again. One the browser wrote stays confirmed, and so
    /// does a bridge note already off trusted (moved, or its folder lowered):
    /// flagging that would claim a bypass that never happened.
    #[tokio::test]
    async fn notes_a_bridge_filed_before_035_go_back_to_unconfirmed() {
        use sqlx::sqlite::SqlitePoolOptions;
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        sqlx::raw_sql(
            "CREATE TABLE notes (
                 note_id TEXT PRIMARY KEY,
                 origin_pairing_id TEXT,
                 access TEXT NOT NULL DEFAULT 'private',
                 level_confirmed INTEGER NOT NULL DEFAULT 1
             );
             INSERT INTO notes (note_id, origin_pairing_id, access) VALUES
                 ('from_browser', NULL, 'trusted'),
                 ('from_bridge', 'pair_1', 'trusted'),
                 ('from_bridge_since_moved', 'pair_1', 'private');",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::raw_sql(include_str!(
            "../migrations/036_bridge_notes_unconfirmed.sql"
        ))
        .execute(&pool)
        .await
        .unwrap();

        let rows: Vec<(String, i64)> =
            sqlx::query_as("SELECT note_id, level_confirmed FROM notes ORDER BY note_id")
                .fetch_all(&pool)
                .await
                .unwrap();
        assert_eq!(
            rows,
            [
                ("from_bridge".to_string(), 0),
                ("from_bridge_since_moved".to_string(), 1),
                ("from_browser".to_string(), 1)
            ]
        );
    }
}
