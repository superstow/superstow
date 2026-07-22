//! Op-log storage. Reads gate on `account_id` via a join with notes;
//! `account_id` on the ops table is informational duplication for that
//! join's cheap WHERE-clause path.

use serde::{Deserialize, Serialize};
use sqlx::{Acquire, Executor, FromRow};

use crate::error::DbError;

#[derive(Debug, Clone, FromRow, Serialize, Deserialize)]
pub struct OpRow {
    pub op_id: String,
    pub note_id: String,
    pub account_id: String,
    pub kind: String,
    pub payload_ciphertext: String,
    pub nonce: String,
    pub associated_data: String,
    pub created_at: String,
    /// Agent provenance, set when the op was introduced by accepting a proposal
    /// (reviewed or auto-accepted). Plaintext, append-only, immutable history.
    /// `None` for ordinary client edits.
    pub pairing_id: Option<String>,
    pub model: Option<String>,
    pub prompt_hint: Option<String>,
    /// Opaque, agent-minted id for the run that produced this op. Captured
    /// verbatim; the server never interprets it.
    pub session_id: Option<String>,
}

/// Insert a batch of ops atomically. Empty batches are a no-op.
/// Trust-the-server: every op's `account_id` is expected to match the
/// calling account; the server's auth middleware sets it.
///
/// Takes anything that can begin a transaction: a `&DbPool` (opens a fresh
/// transaction) or an in-progress `&mut Transaction` / connection (opens a
/// nested savepoint that releases on success). Either way the batch is
/// all-or-nothing, and when the caller passes its own transaction the ops
/// compose into that outer unit of work.
pub async fn insert_batch<'a, A>(acquire: A, ops: &[OpRow]) -> Result<(), DbError>
where
    A: Acquire<'a, Database = sqlx::Sqlite>,
{
    if ops.is_empty() {
        return Ok(());
    }
    let mut tx = acquire.begin().await?;
    for op in ops {
        sqlx::query(
            "INSERT INTO ops \
             (op_id, note_id, account_id, kind, payload_ciphertext, nonce, \
              associated_data, created_at, pairing_id, model, prompt_hint, session_id) \
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(&op.op_id)
        .bind(&op.note_id)
        .bind(&op.account_id)
        .bind(&op.kind)
        .bind(&op.payload_ciphertext)
        .bind(&op.nonce)
        .bind(&op.associated_data)
        .bind(&op.created_at)
        .bind(&op.pairing_id)
        .bind(&op.model)
        .bind(&op.prompt_hint)
        .bind(&op.session_id)
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;
    Ok(())
}

/// Return all ops for `note_id` strictly newer than `since`, ordered
/// ascending. Gated by `account_id` via a join with notes — a caller who
/// guesses a note id from another account gets an empty list.
pub async fn list_since(
    executor: impl Executor<'_, Database = sqlx::Sqlite>,
    note_id: &str,
    account_id: &str,
    since: &str,
) -> Result<Vec<OpRow>, DbError> {
    let rows = sqlx::query_as::<_, OpRow>(
        "SELECT o.op_id, o.note_id, o.account_id, o.kind, o.payload_ciphertext, \
                o.nonce, o.associated_data, o.created_at, \
                o.pairing_id, o.model, o.prompt_hint, o.session_id \
         FROM ops o \
         JOIN notes n ON o.note_id = n.note_id \
         WHERE o.note_id = ? AND n.account_id = ? AND o.created_at > ? \
         ORDER BY o.created_at ASC",
    )
    .bind(note_id)
    .bind(account_id)
    .bind(since)
    .fetch_all(executor)
    .await?;
    Ok(rows)
}

/// Return the most recent op for `note_id`, or `None` if the note has none.
/// Account-scoped via the same join as [`list_since`].
///
/// Tie-break mirrors [`crate::snapshots::get_latest_for_note`]: ops written in
/// one batch share a `created_at`, so `rowid DESC` breaks the tie the same way
/// the previous `list_since(.., "")` + `.last()` idiom did (which took the last
/// row of the ascending scan) — same answer, one row instead of the whole
/// history.
pub async fn get_latest(
    executor: impl Executor<'_, Database = sqlx::Sqlite>,
    note_id: &str,
    account_id: &str,
) -> Result<Option<OpRow>, DbError> {
    let row = sqlx::query_as::<_, OpRow>(
        "SELECT o.op_id, o.note_id, o.account_id, o.kind, o.payload_ciphertext, \
                o.nonce, o.associated_data, o.created_at, \
                o.pairing_id, o.model, o.prompt_hint, o.session_id \
         FROM ops o \
         JOIN notes n ON o.note_id = n.note_id \
         WHERE o.note_id = ? AND n.account_id = ? \
         ORDER BY o.created_at DESC, o.rowid DESC LIMIT 1",
    )
    .bind(note_id)
    .bind(account_id)
    .fetch_optional(executor)
    .await?;
    Ok(row)
}

/// Delete ops for a note where `created_at` equals `at`. Used by proposal
/// undo to reverse ops that were inserted when the proposal was accepted.
/// Account-scoped (defence in depth). Returns the number of rows deleted.
pub async fn delete_for_note_at(
    executor: impl Executor<'_, Database = sqlx::Sqlite>,
    note_id: &str,
    account_id: &str,
    at: &str,
) -> Result<u64, DbError> {
    let result = sqlx::query(
        "DELETE FROM ops WHERE note_id = ? AND created_at = ? \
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

    fn op_sample(op_id: &str, note_id: &str, account_id: &str, created_at: &str) -> OpRow {
        OpRow {
            op_id: op_id.into(),
            note_id: note_id.into(),
            account_id: account_id.into(),
            kind: "paragraph.replace".into(),
            payload_ciphertext: "envelope_b64".into(),
            nonce: String::new(),
            associated_data: String::new(),
            created_at: created_at.into(),
            pairing_id: None,
            model: None,
            prompt_hint: None,
            session_id: None,
        }
    }

    #[tokio::test]
    async fn insert_batch_and_list_since() {
        let pool = pool_with_two_accounts().await;
        notes::insert(&pool, &notes::tests::note_sample("note_o", "ACRN-OWN"))
            .await
            .unwrap();

        let batch = vec![
            op_sample("op_1", "note_o", "ACRN-OWN", "2026-05-23T01:00:00Z"),
            op_sample("op_2", "note_o", "ACRN-OWN", "2026-05-23T02:00:00Z"),
            op_sample("op_3", "note_o", "ACRN-OWN", "2026-05-23T03:00:00Z"),
        ];
        insert_batch(&pool, &batch).await.unwrap();

        let after_1 = list_since(&pool, "note_o", "ACRN-OWN", "2026-05-23T01:00:00Z")
            .await
            .unwrap();
        assert_eq!(after_1.len(), 2);
        assert_eq!(after_1[0].op_id, "op_2");
    }

    /// `get_latest` replaces the `list_since(.., "")` + `.last()` idiom the MCP
    /// adapter used in two places. It must agree with it exactly — including
    /// when a batch shares one `created_at`, which is the case the `rowid DESC`
    /// tie-break exists for.
    #[tokio::test]
    async fn get_latest_matches_list_since_last() {
        let pool = pool_with_two_accounts().await;
        notes::insert(&pool, &notes::tests::note_sample("note_h", "ACRN-OWN"))
            .await
            .unwrap();

        // No ops yet.
        assert!(get_latest(&pool, "note_h", "ACRN-OWN")
            .await
            .unwrap()
            .is_none());

        // Distinct timestamps.
        insert_batch(
            &pool,
            &[
                op_sample("op_a", "note_h", "ACRN-OWN", "2026-05-23T01:00:00Z"),
                op_sample("op_b", "note_h", "ACRN-OWN", "2026-05-23T02:00:00Z"),
            ],
        )
        .await
        .unwrap();
        let via_list = list_since(&pool, "note_h", "ACRN-OWN", "").await.unwrap();
        let latest = get_latest(&pool, "note_h", "ACRN-OWN")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(latest.op_id, via_list.last().unwrap().op_id);
        assert_eq!(latest.op_id, "op_b");

        // Tie: three ops sharing one `created_at`, as a single accept batch
        // writes them. Both idioms must pick the same row.
        insert_batch(
            &pool,
            &[
                op_sample("op_c", "note_h", "ACRN-OWN", "2026-05-23T03:00:00Z"),
                op_sample("op_d", "note_h", "ACRN-OWN", "2026-05-23T03:00:00Z"),
                op_sample("op_e", "note_h", "ACRN-OWN", "2026-05-23T03:00:00Z"),
            ],
        )
        .await
        .unwrap();
        let via_list = list_since(&pool, "note_h", "ACRN-OWN", "").await.unwrap();
        let latest = get_latest(&pool, "note_h", "ACRN-OWN")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(latest.op_id, via_list.last().unwrap().op_id);
    }

    #[tokio::test]
    async fn get_latest_is_account_scoped() {
        let pool = pool_with_two_accounts().await;
        notes::insert(&pool, &notes::tests::note_sample("note_s", "ACRN-OWN"))
            .await
            .unwrap();
        insert_batch(
            &pool,
            &[op_sample(
                "op_1",
                "note_s",
                "ACRN-OWN",
                "2026-05-23T01:00:00Z",
            )],
        )
        .await
        .unwrap();
        // The other account cannot read the op by guessing the note id.
        assert!(get_latest(&pool, "note_s", "ACRN-OTHER")
            .await
            .unwrap()
            .is_none());
    }

    #[tokio::test]
    async fn other_account_sees_no_ops() {
        let pool = pool_with_two_accounts().await;
        notes::insert(&pool, &notes::tests::note_sample("note_x", "ACRN-OWN"))
            .await
            .unwrap();
        insert_batch(
            &pool,
            &[op_sample(
                "op_x",
                "note_x",
                "ACRN-OWN",
                "2026-05-23T00:00:00Z",
            )],
        )
        .await
        .unwrap();

        assert!(list_since(&pool, "note_x", "ACRN-OTHER", "")
            .await
            .unwrap()
            .is_empty());
    }

    #[tokio::test]
    async fn insert_batch_composes_into_an_outer_transaction() {
        // When handed an in-progress transaction, insert_batch opens a nested
        // savepoint that composes into the caller's unit of work: if the outer
        // transaction rolls back, the ops go with it.
        let pool = pool_with_two_accounts().await;
        notes::insert(&pool, &notes::tests::note_sample("note_tx", "ACRN-OWN"))
            .await
            .unwrap();

        let mut tx = pool.begin().await.unwrap();
        insert_batch(
            &mut *tx,
            &[op_sample(
                "op_r",
                "note_tx",
                "ACRN-OWN",
                "2026-05-23T01:00:00Z",
            )],
        )
        .await
        .unwrap();
        // Roll the outer transaction back — the batch must not survive.
        tx.rollback().await.unwrap();
        assert!(
            list_since(&pool, "note_tx", "ACRN-OWN", "")
                .await
                .unwrap()
                .is_empty(),
            "ops must roll back with the outer transaction"
        );

        // Now commit the outer transaction — the batch persists.
        let mut tx = pool.begin().await.unwrap();
        insert_batch(
            &mut *tx,
            &[op_sample(
                "op_c",
                "note_tx",
                "ACRN-OWN",
                "2026-05-23T02:00:00Z",
            )],
        )
        .await
        .unwrap();
        tx.commit().await.unwrap();
        let ops = list_since(&pool, "note_tx", "ACRN-OWN", "").await.unwrap();
        assert_eq!(ops.len(), 1);
        assert_eq!(ops[0].op_id, "op_c");
    }

    #[tokio::test]
    async fn empty_batch_is_noop() {
        let pool = pool_with_two_accounts().await;
        notes::insert(&pool, &notes::tests::note_sample("note_e", "ACRN-OWN"))
            .await
            .unwrap();
        insert_batch(&pool, &[]).await.unwrap();
        assert!(list_since(&pool, "note_e", "ACRN-OWN", "")
            .await
            .unwrap()
            .is_empty());
    }

    #[tokio::test]
    async fn provenance_round_trips_per_op_and_is_immutable() {
        let pool = pool_with_two_accounts().await;
        notes::insert(&pool, &notes::tests::note_sample("note_pv", "ACRN-OWN"))
            .await
            .unwrap();

        // An agent-accepted op carries provenance; a later ordinary edit op
        // carries none. Each op holds its own — a new op never rewrites the old.
        let mut agent_op = op_sample("op_a", "note_pv", "ACRN-OWN", "2026-05-23T01:00:00Z");
        agent_op.pairing_id = Some("pair-xyz".into());
        agent_op.model = Some("claude-opus-4.8".into());
        agent_op.prompt_hint = Some("tighten the intro".into());
        agent_op.session_id = Some("run-7f3a".into());
        let plain_op = op_sample("op_b", "note_pv", "ACRN-OWN", "2026-05-23T02:00:00Z");
        insert_batch(&pool, &[agent_op, plain_op]).await.unwrap();

        let ops = list_since(&pool, "note_pv", "ACRN-OWN", "").await.unwrap();
        assert_eq!(ops.len(), 2);
        assert_eq!(ops[0].pairing_id.as_deref(), Some("pair-xyz"));
        assert_eq!(ops[0].model.as_deref(), Some("claude-opus-4.8"));
        assert_eq!(ops[0].prompt_hint.as_deref(), Some("tighten the intro"));
        assert_eq!(ops[0].session_id.as_deref(), Some("run-7f3a"));
        // The ordinary edit op is unmarked, and the agent op's provenance stands.
        assert!(ops[1].pairing_id.is_none());
        assert!(ops[1].model.is_none());
        assert!(ops[1].session_id.is_none());
    }

    #[tokio::test]
    async fn purge_note_cascades_to_ops() {
        let pool = pool_with_two_accounts().await;
        notes::insert(&pool, &notes::tests::note_sample("note_p", "ACRN-OWN"))
            .await
            .unwrap();
        insert_batch(
            &pool,
            &[op_sample(
                "op_p",
                "note_p",
                "ACRN-OWN",
                "2026-05-23T00:00:00Z",
            )],
        )
        .await
        .unwrap();

        notes::purge(&pool, "note_p", "ACRN-OWN").await.unwrap();
        assert!(list_since(&pool, "note_p", "ACRN-OWN", "")
            .await
            .unwrap()
            .is_empty());
    }
}
