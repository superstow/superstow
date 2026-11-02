//! Snapshot storage. The `account_id` gate is enforced via a join with
//! `notes` — snapshots themselves don't carry an account column, but a
//! snapshot is only legitimate to read or insert against if the note
//! belongs to the calling account.

use serde::{Deserialize, Serialize};
use sqlx::{Executor, FromRow};

use crate::error::DbError;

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
    // Stamped with the key the note is sealed under right now, read in the same
    // statement: a snapshot always records the key its writer had to use.
    sqlx::query(
        "INSERT INTO snapshots \
         (snapshot_id, note_id, payload, nonce, associated_data, op_count, created_at, seal_key) \
         VALUES (?, ?, ?, ?, ?, ?, ?, \
                 COALESCE((SELECT seal_key FROM notes WHERE note_id = ?), 0))",
    )
    .bind(&row.snapshot_id)
    .bind(&row.note_id)
    .bind(&row.payload)
    .bind(&row.nonce)
    .bind(&row.associated_data)
    .bind(row.op_count)
    .bind(&row.created_at)
    .bind(&row.note_id)
    .execute(executor)
    .await?;
    Ok(())
}

/// Return the head snapshot for `note_id`, but only if the note belongs
/// to `account_id`. A snapshot under another account returns `None`.
pub async fn get_latest_for_note(
    executor: impl Executor<'_, Database = sqlx::Sqlite>,
    note_id: &str,
    account_id: &str,
) -> Result<Option<SnapshotRow>, DbError> {
    let row = sqlx::query_as::<_, SnapshotRow>(
        "SELECT s.snapshot_id, s.note_id, s.payload, s.nonce, \
                s.associated_data, s.op_count, s.created_at \
         FROM snapshots s \
         JOIN notes n ON s.note_id = n.note_id \
         WHERE s.note_id = ? AND n.account_id = ? \
         ORDER BY s.created_at DESC, s.rowid DESC LIMIT 1",
    )
    .bind(note_id)
    .bind(account_id)
    .fetch_optional(executor)
    .await?;
    Ok(row)
}

/// The head snapshot **id** for every note in `note_ids` (which must belong to
/// `account_id` — rows under another account are excluded, mirroring
/// `get_latest_for_note`), returned as a map. Batched because the review list
/// asks for the head of every pending target at once; the per-note query
/// ordered by `created_at DESC, rowid DESC`, and this preserves that ordering
/// per note so "latest" means the same thing in both.
pub async fn latest_snapshot_ids(
    executor: impl Executor<'_, Database = sqlx::Sqlite>,
    account_id: &str,
    note_ids: &[&str],
) -> Result<std::collections::HashMap<String, String>, DbError> {
    Ok(latest_snapshot_rows(executor, account_id, note_ids)
        .await?
        .into_iter()
        .collect())
}

async fn latest_snapshot_rows(
    executor: impl Executor<'_, Database = sqlx::Sqlite>,
    account_id: &str,
    note_ids: &[&str],
) -> Result<Vec<(String, String)>, DbError> {
    if note_ids.is_empty() {
        return Ok(Vec::new());
    }
    let placeholders = std::iter::repeat_n("?", note_ids.len())
        .collect::<Vec<_>>()
        .join(", ");
    let sql = format!(
        "SELECT n.note_id, \
                (SELECT s.snapshot_id FROM snapshots s \
                 WHERE s.note_id = n.note_id \
                 ORDER BY s.created_at DESC, s.rowid DESC LIMIT 1) AS head \
         FROM notes n \
         WHERE n.account_id = ? AND n.note_id IN ({placeholders}) AND head IS NOT NULL"
    );
    let mut query = sqlx::query_as::<_, (String, String)>(&sql).bind(account_id);
    for id in note_ids {
        query = query.bind(id);
    }
    Ok(query.fetch_all(executor).await?)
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

        assert!(notes::purge(&pool, "note_c", "ACRN-OWN").await.unwrap());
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
    async fn latest_snapshot_ids_batches_heads_and_gates_on_account() {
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

        let heads = latest_snapshot_ids(&pool, "ACRN-OWN", &["note_b1", "note_b2", "note_b3"])
            .await
            .unwrap();
        assert_eq!(heads.len(), 2);
        assert_eq!(heads.get("note_b1").unwrap(), "snap_b1_new");
        assert_eq!(heads.get("note_b2").unwrap(), "snap_b2");

        // An empty request is an empty map, not a query with no placeholders.
        assert!(latest_snapshot_ids(&pool, "ACRN-OWN", &[])
            .await
            .unwrap()
            .is_empty());
    }
}
