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
    pub ciphertext: String,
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
    sqlx::query(
        "INSERT INTO snapshots \
         (snapshot_id, note_id, ciphertext, nonce, associated_data, op_count, created_at) \
         VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&row.snapshot_id)
    .bind(&row.note_id)
    .bind(&row.ciphertext)
    .bind(&row.nonce)
    .bind(&row.associated_data)
    .bind(row.op_count)
    .bind(&row.created_at)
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
        "SELECT s.snapshot_id, s.note_id, s.ciphertext, s.nonce, \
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
            ciphertext: "envelope_b64".into(),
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
}
