//! Snapshot storage. The `account_id` gate is enforced via a join with
//! `notes` — snapshots themselves don't carry an account column, but a
//! snapshot is only legitimate to read or insert against if the note
//! belongs to the calling account.

use std::collections::HashMap;

use serde::{Deserialize, Serialize};
use sqlx::{Executor, FromRow, SqliteConnection};

use crate::error::DbError;
use crate::sql::{bind_in, fetch_in, placeholders};

#[derive(Debug, Clone, FromRow, Serialize, Deserialize)]
pub struct SnapshotRow {
    pub snapshot_id: String,
    pub note_id: String,
    pub payload: String,
    pub nonce: String,
    pub associated_data: String,
    pub op_count: i64,
    pub created_at: String,
}

/// Trust-the-server insert: the server is expected to have already
/// verified that `row.note_id` belongs to the calling account (e.g. via
/// a preceding `notes::get_by_id`). For stronger atomicity, wrap the
/// ownership check + this insert in a single transaction at the server
/// layer.
pub async fn insert(
    executor: impl Executor<'_, Database = sqlx::Sqlite>,
    row: &SnapshotRow,
) -> Result<(), DbError> {
    insert_with(executor, row, None, None).await
}

/// `insert` for the text an agent's edit wrote, by an accept or landing without
/// review. Marked with the agent, which History names and the history rule
/// reads, so neither needs the proposal afterwards. Not for a new note's first
/// snapshot: that note has an origin of its own.
pub async fn insert_from_agent(
    executor: impl Executor<'_, Database = sqlx::Sqlite>,
    row: &SnapshotRow,
    pairing_id: &str,
    model: Option<&str>,
) -> Result<(), DbError> {
    insert_with(executor, row, None, Some((pairing_id, model))).await
}

/// `insert` for a re-seal of `of`: the same text under another key. Recorded
/// against the snapshot that first wrote that text, so a chain of re-seals
/// names one body.
pub async fn insert_reseal(
    executor: impl Executor<'_, Database = sqlx::Sqlite>,
    row: &SnapshotRow,
    of: &str,
) -> Result<(), DbError> {
    insert_with(executor, row, Some(of), None).await
}

async fn insert_with(
    executor: impl Executor<'_, Database = sqlx::Sqlite>,
    row: &SnapshotRow,
    of: Option<&str>,
    agent: Option<(&str, Option<&str>)>,
) -> Result<(), DbError> {
    // Stamped with the key the note is sealed under right now, read in the same
    // statement: a snapshot always records the key its writer had to use.
    sqlx::query(
        "INSERT INTO snapshots \
         (snapshot_id, note_id, payload, nonce, associated_data, op_count, created_at, seal_key, \
          body_of, origin_pairing_id, origin_model) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, \
                 COALESCE((SELECT seal_key FROM notes WHERE note_id = ?2), 0), \
                 CASE WHEN ?8 IS NULL THEN NULL ELSE \
                   COALESCE((SELECT body_of FROM snapshots WHERE snapshot_id = ?8), ?8) END, \
                 ?9, ?10)",
    )
    .bind(&row.snapshot_id)
    .bind(&row.note_id)
    .bind(&row.payload)
    .bind(&row.nonce)
    .bind(&row.associated_data)
    .bind(row.op_count)
    .bind(&row.created_at)
    .bind(of)
    .bind(agent.map(|(pairing_id, _)| pairing_id))
    .bind(agent.and_then(|(_, model)| model))
    .execute(executor)
    .await?;
    Ok(())
}

/// Whether the note's head carries other text than `base`, a snapshot read
/// earlier. A re-seal of `base`, or a re-seal of a re-seal, carries the same
/// text. A note with no head has moved.
pub async fn body_moved_from(
    executor: impl Executor<'_, Database = sqlx::Sqlite>,
    account_id: &str,
    note_id: &str,
    base: &str,
) -> Result<bool, DbError> {
    let (moved,): (bool,) = sqlx::query_as(concat!(
        "SELECT COALESCE( \
           (SELECT COALESCE(s.body_of, s.snapshot_id) FROM snapshots s \
            JOIN notes n ON s.note_id = n.note_id \
            WHERE s.note_id = ?1 AND n.account_id = ?2 ",
        head_first!("s"),
        "), '') \
         IS NOT COALESCE( \
           (SELECT COALESCE(body_of, snapshot_id) FROM snapshots \
            WHERE snapshot_id = ?3 AND note_id = ?1), ?3)",
    ))
    .bind(note_id)
    .bind(account_id)
    .bind(base)
    .fetch_one(executor)
    .await?;
    Ok(moved)
}

/// Whether anything was written to the note's body after `at`: a save, or a
/// re-seal of the same text under another key.
pub async fn written_after(
    executor: impl Executor<'_, Database = sqlx::Sqlite>,
    account_id: &str,
    note_id: &str,
    at: &str,
) -> Result<bool, DbError> {
    let (found,): (bool,) = sqlx::query_as(
        "SELECT EXISTS (SELECT 1 FROM snapshots s JOIN notes n ON s.note_id = n.note_id \
                        WHERE s.note_id = ? AND n.account_id = ? AND s.created_at > ?)",
    )
    .bind(note_id)
    .bind(account_id)
    .bind(at)
    .fetch_one(executor)
    .await?;
    Ok(found)
}

/// Return the head snapshot for `note_id`, but only if the note belongs
/// to `account_id`. A snapshot under another account returns `None`.
pub async fn get_latest_for_note(
    executor: impl Executor<'_, Database = sqlx::Sqlite>,
    note_id: &str,
    account_id: &str,
) -> Result<Option<SnapshotRow>, DbError> {
    let row = sqlx::query_as::<_, SnapshotRow>(concat!(
        "SELECT s.snapshot_id, s.note_id, s.payload, s.nonce, \
                s.associated_data, s.op_count, s.created_at \
         FROM snapshots s \
         JOIN notes n ON s.note_id = n.note_id \
         WHERE s.note_id = ? AND n.account_id = ? ",
        head_first!("s"),
    ))
    .bind(note_id)
    .bind(account_id)
    .fetch_optional(executor)
    .await?;
    Ok(row)
}

/// A snapshot with the key it was sealed under: 0 the content key, n shared
/// key version n.
#[derive(Debug, Clone, FromRow)]
pub struct SealedSnapshot {
    #[sqlx(flatten)]
    pub row: SnapshotRow,
    pub seal_key: i64,
}

/// One snapshot of a live note, `snapshot_id`, with its key, if the note is
/// `account_id`'s and the snapshot is one of its own: an earlier version as
/// History opens it. A note in the trash has none to show. One read, so the
/// key is the row's own.
pub async fn get_for_note(
    executor: impl Executor<'_, Database = sqlx::Sqlite>,
    account_id: &str,
    note_id: &str,
    snapshot_id: &str,
) -> Result<Option<SealedSnapshot>, DbError> {
    Ok(sqlx::query_as::<_, SealedSnapshot>(
        "SELECT s.snapshot_id, s.note_id, s.payload, s.nonce, \
                s.associated_data, s.op_count, s.created_at, s.seal_key \
         FROM snapshots s JOIN notes n ON s.note_id = n.note_id \
         WHERE s.snapshot_id = ? AND s.note_id = ? AND n.account_id = ? \
           AND n.deleted_at IS NULL",
    )
    .bind(snapshot_id)
    .bind(note_id)
    .bind(account_id)
    .fetch_optional(executor)
    .await?)
}

/// A note's head as a read of several first finds it: which snapshot, and
/// how many bytes its sealed body holds, without reading the body.
#[derive(Debug, Clone, FromRow, PartialEq, Eq)]
pub struct HeadSize {
    pub note_id: String,
    pub snapshot_id: String,
    pub size: i64,
}

/// The head of each of `note_ids` that is `account_id`'s, as
/// `get_latest_for_note` reads one, without its body. A note with no head, or
/// another account's, is left out.
pub async fn head_sizes(
    conn: &mut SqliteConnection,
    account_id: &str,
    note_ids: &[&str],
) -> Result<Vec<HeadSize>, DbError> {
    head_sizes_where(conn, account_id, note_ids, "").await
}

/// `head_sizes`, keeping only the heads that also meet `rule`, a condition on
/// the note `n` and its head `s` (empty, or starting with `AND`). The head is
/// picked first and the rule checked after, so a note whose head fails it is
/// left out rather than answered with an older snapshot that passes.
pub(crate) async fn head_sizes_where(
    conn: &mut SqliteConnection,
    account_id: &str,
    note_ids: &[&str],
    rule: &'static str,
) -> Result<Vec<HeadSize>, DbError> {
    fetch_in(conn, account_id, note_ids, |n| {
        format!(
            concat!(
                "SELECT n.note_id, s.snapshot_id, octet_length(s.payload) AS size \
                 FROM notes n JOIN snapshots s ON s.snapshot_id = ( \
                   SELECT h.snapshot_id FROM snapshots h WHERE h.note_id = n.note_id ",
                head_first!("h"),
                ") WHERE n.account_id = ? AND n.note_id IN ({}) {}"
            ),
            placeholders(n),
            rule
        )
    })
    .await
}

/// Each of `snapshot_ids` that belongs to one of `account_id`'s notes, with
/// the key it was sealed under, in no particular order. One not found is left
/// out.
pub async fn sealed_by_ids(
    conn: &mut SqliteConnection,
    account_id: &str,
    snapshot_ids: &[&str],
) -> Result<Vec<SealedSnapshot>, DbError> {
    fetch_in(conn, account_id, snapshot_ids, |n| {
        format!(
            "SELECT s.snapshot_id, s.note_id, s.payload, s.nonce, \
                    s.associated_data, s.op_count, s.created_at, s.seal_key \
             FROM snapshots s JOIN notes n ON s.note_id = n.note_id \
             WHERE n.account_id = ? AND s.snapshot_id IN ({})",
            placeholders(n)
        )
    })
    .await
}

/// The text each note in `note_ids` holds at its head, as a body id: the
/// snapshot that first wrote that text (`body_of`, for a re-seal), or the
/// head's own id. Two snapshots with one body id carry the same text, as
/// `body_moved_from` compares them. Notes under another account are left out,
/// mirroring `get_latest_for_note`. Batched because the review list asks for
/// the head of every pending target at once; the per-note query orders by
/// `created_at DESC, rowid DESC`, and this keeps that order per note so
/// "latest" means the same thing in both.
pub async fn latest_body_ids(
    executor: impl Executor<'_, Database = sqlx::Sqlite>,
    account_id: &str,
    note_ids: &[&str],
) -> Result<HashMap<String, String>, DbError> {
    Ok(latest_snapshot_rows(executor, account_id, note_ids)
        .await?
        .into_iter()
        .collect())
}

/// The body id (see `latest_body_ids`) of each of `snapshot_ids` found under
/// `account_id`, by snapshot id, with the note it belongs to. One not found is
/// left out: as `body_moved_from` reads it, such an id is its own body.
pub async fn body_ids(
    executor: impl Executor<'_, Database = sqlx::Sqlite>,
    account_id: &str,
    snapshot_ids: &[&str],
) -> Result<HashMap<String, BodyId>, DbError> {
    if snapshot_ids.is_empty() {
        return Ok(HashMap::new());
    }
    let sql = format!(
        "SELECT s.snapshot_id, s.note_id, COALESCE(s.body_of, s.snapshot_id) \
         FROM snapshots s JOIN notes n ON s.note_id = n.note_id \
         WHERE n.account_id = ? AND s.snapshot_id IN ({})",
        placeholders(snapshot_ids.len())
    );
    let query = sqlx::query_as::<_, (String, String, String)>(&sql).bind(account_id);
    Ok(bind_in(query, snapshot_ids)
        .fetch_all(executor)
        .await?
        .into_iter()
        .map(|(snapshot_id, note_id, body)| (snapshot_id, BodyId { note_id, body }))
        .collect())
}

/// Which text a snapshot carries: see `body_ids`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BodyId {
    pub note_id: String,
    pub body: String,
}

async fn latest_snapshot_rows(
    executor: impl Executor<'_, Database = sqlx::Sqlite>,
    account_id: &str,
    note_ids: &[&str],
) -> Result<Vec<(String, String)>, DbError> {
    if note_ids.is_empty() {
        return Ok(Vec::new());
    }
    let sql = format!(
        concat!(
            "SELECT n.note_id, \
                    (SELECT COALESCE(s.body_of, s.snapshot_id) FROM snapshots s \
                     WHERE s.note_id = n.note_id ",
            head_first!("s"),
            ") AS head \
             FROM notes n \
             WHERE n.account_id = ? AND n.note_id IN ({}) AND head IS NOT NULL"
        ),
        placeholders(note_ids.len())
    );
    let query = sqlx::query_as::<_, (String, String)>(&sql).bind(account_id);
    Ok(bind_in(query, note_ids).fetch_all(executor).await?)
}

/// Delete snapshots for a note created at exactly `at`. Used by proposal-undo to
/// remove the snapshot an accept materialised (mirrors `ops::delete_for_note_at`),
/// so undo restores the prior snapshot as the head. Account-scoped (defence in
/// depth: the note already belongs to the caller via the proposal). Returns rows
/// affected.
pub async fn delete_for_note_at(
    executor: impl Executor<'_, Database = sqlx::Sqlite>,
    note_id: &str,
    account_id: &str,
    at: &str,
) -> Result<u64, DbError> {
    let result = sqlx::query(
        "DELETE FROM snapshots WHERE note_id = ? AND created_at = ? \
         AND note_id IN (SELECT note_id FROM notes WHERE account_id = ?)",
    )
    .bind(note_id)
    .bind(at)
    .bind(account_id)
    .execute(executor)
    .await?;
    Ok(result.rows_affected())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::notes::{self, tests::pool_with_two_accounts};

    fn snap_sample(
        snapshot_id: &str,
        note_id: &str,
        created_at: &str,
        op_count: i64,
    ) -> SnapshotRow {
        SnapshotRow {
            snapshot_id: snapshot_id.into(),
            note_id: note_id.into(),
            payload: "envelope_b64".into(),
            nonce: String::new(),
            associated_data: "ad_b64".into(),
            op_count,
            created_at: created_at.into(),
        }
    }

    #[tokio::test]
    async fn insert_and_get_latest() {
        let pool = pool_with_two_accounts().await;
        notes::insert(&pool, &notes::tests::note_sample("note_s", "ACRN-OWN"))
            .await
            .unwrap();

        insert(
            &pool,
            &snap_sample("snap_1", "note_s", "2026-05-23T01:00:00Z", 0),
        )
        .await
        .unwrap();
        insert(
            &pool,
            &snap_sample("snap_2", "note_s", "2026-05-23T02:00:00Z", 3),
        )
        .await
        .unwrap();

        let head = get_latest_for_note(&pool, "note_s", "ACRN-OWN")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(head.snapshot_id, "snap_2");
        assert_eq!(head.op_count, 3);
    }

    #[tokio::test]
    async fn other_account_cannot_read_snapshot() {
        let pool = pool_with_two_accounts().await;
        notes::insert(&pool, &notes::tests::note_sample("note_o", "ACRN-OWN"))
            .await
            .unwrap();
        insert(
            &pool,
            &snap_sample("snap_o", "note_o", "2026-05-23T00:00:00Z", 0),
        )
        .await
        .unwrap();

        assert!(get_latest_for_note(&pool, "note_o", "ACRN-OTHER")
            .await
            .unwrap()
            .is_none());
    }

    #[tokio::test]
    async fn purge_note_cascades_to_snapshots() {
        let pool = pool_with_two_accounts().await;
        notes::insert(&pool, &notes::tests::note_sample("note_c", "ACRN-OWN"))
            .await
            .unwrap();
        insert(
            &pool,
            &snap_sample("snap_c", "note_c", "2026-05-23T00:00:00Z", 0),
        )
        .await
        .unwrap();

        // The live purge path; a fresh note's metadata version is 0.
        assert!(crate::sealed::purge_note(&pool, "ACRN-OWN", "note_c", 0)
            .await
            .unwrap());
        assert!(get_latest_for_note(&pool, "note_c", "ACRN-OWN")
            .await
            .unwrap()
            .is_none());
    }

    #[tokio::test]
    async fn latest_snapshot_rows_returns_one_row_per_note() {
        let pool = pool_with_two_accounts().await;
        notes::insert(&pool, &notes::tests::note_sample("note_r", "ACRN-OWN"))
            .await
            .unwrap();
        for (id, at, count) in [
            ("snap_r_1", "2026-05-23T00:00:00Z", 0),
            ("snap_r_2", "2026-05-24T00:00:00Z", 1),
            ("snap_r_3", "2026-05-25T00:00:00Z", 2),
        ] {
            insert(&pool, &snap_sample(id, "note_r", at, count))
                .await
                .unwrap();
        }

        let rows = latest_snapshot_rows(&pool, "ACRN-OWN", &["note_r"])
            .await
            .unwrap();

        assert_eq!(rows, vec![("note_r".to_string(), "snap_r_3".to_string())]);
    }

    #[tokio::test]
    async fn latest_body_ids_batches_heads_and_gates_on_account() {
        let pool = pool_with_two_accounts().await;
        notes::insert(&pool, &notes::tests::note_sample("note_b1", "ACRN-OWN"))
            .await
            .unwrap();
        notes::insert(&pool, &notes::tests::note_sample("note_b2", "ACRN-OWN"))
            .await
            .unwrap();
        notes::insert(&pool, &notes::tests::note_sample("note_b3", "ACRN-OTHER"))
            .await
            .unwrap();
        // Two snapshots for one note: the later one wins, per the same
        // created_at-then-rowid order the per-note query uses.
        insert(
            &pool,
            &snap_sample("snap_b1_old", "note_b1", "2026-05-23T00:00:00Z", 0),
        )
        .await
        .unwrap();
        insert(
            &pool,
            &snap_sample("snap_b1_new", "note_b1", "2026-05-24T00:00:00Z", 1),
        )
        .await
        .unwrap();
        insert(
            &pool,
            &snap_sample("snap_b2", "note_b2", "2026-05-24T00:00:00Z", 0),
        )
        .await
        .unwrap();
        // A snapshot under a foreign account: invisible to this account.
        insert(
            &pool,
            &snap_sample("snap_b3", "note_b3", "2026-05-24T00:00:00Z", 0),
        )
        .await
        .unwrap();

        let heads = latest_body_ids(&pool, "ACRN-OWN", &["note_b1", "note_b2", "note_b3"])
            .await
            .unwrap();
        assert_eq!(heads.len(), 2);
        assert_eq!(heads.get("note_b1").unwrap(), "snap_b1_new");
        assert_eq!(heads.get("note_b2").unwrap(), "snap_b2");

        // An empty request is an empty map, not a query with no placeholders.
        assert!(latest_body_ids(&pool, "ACRN-OWN", &[])
            .await
            .unwrap()
            .is_empty());
    }

    #[tokio::test]
    async fn a_re_seal_carries_the_body_id_of_the_text_it_holds() {
        let pool = pool_with_two_accounts().await;
        notes::insert(&pool, &notes::tests::note_sample("note_s", "ACRN-OWN"))
            .await
            .unwrap();
        notes::insert(&pool, &notes::tests::note_sample("note_x", "ACRN-OTHER"))
            .await
            .unwrap();
        insert(
            &pool,
            &snap_sample("snap_s1", "note_s", "2026-05-23T00:00:00Z", 0),
        )
        .await
        .unwrap();
        // A re-seal of a re-seal names the snapshot that wrote the text.
        insert_reseal(
            &pool,
            &snap_sample("snap_s2", "note_s", "2026-05-24T00:00:00Z", 0),
            "snap_s1",
        )
        .await
        .unwrap();
        insert_reseal(
            &pool,
            &snap_sample("snap_s3", "note_s", "2026-05-25T00:00:00Z", 0),
            "snap_s2",
        )
        .await
        .unwrap();
        insert(
            &pool,
            &snap_sample("snap_x1", "note_x", "2026-05-23T00:00:00Z", 0),
        )
        .await
        .unwrap();

        let heads = latest_body_ids(&pool, "ACRN-OWN", &["note_s"])
            .await
            .unwrap();
        assert_eq!(heads.get("note_s").unwrap(), "snap_s1");

        let bodies = body_ids(
            &pool,
            "ACRN-OWN",
            &["snap_s1", "snap_s3", "snap_x1", "snap_none"],
        )
        .await
        .unwrap();
        let of = |note: &str, body: &str| BodyId {
            note_id: note.into(),
            body: body.into(),
        };
        assert_eq!(
            bodies.len(),
            2,
            "another account's and an unknown id are left out"
        );
        assert_eq!(bodies.get("snap_s1"), Some(&of("note_s", "snap_s1")));
        assert_eq!(bodies.get("snap_s3"), Some(&of("note_s", "snap_s1")));
        assert!(body_ids(&pool, "ACRN-OWN", &[]).await.unwrap().is_empty());
    }
}
