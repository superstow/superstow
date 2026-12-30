use serde::{Deserialize, Serialize};
use sqlx::{Executor, FromRow};

use crate::error::DbError;
use crate::pool::DbPool;
use crate::types::ProposalStatus;

#[derive(Debug, Clone, FromRow, Serialize, Deserialize)]
pub struct ProposalRow {
    pub proposal_id: String,
    pub account_id: String,
    pub target_note_id: Option<String>,
    pub pairing_id: String,
    pub body_ciphertext: String,
    pub nonce: String,
    pub associated_data: String,
    pub status: ProposalStatus,
    pub resolution_reason_ciphertext: Option<String>,
    pub created_at: String,
    pub resolved_at: Option<String>,
    /// `true` when this proposal was auto-accepted by a trusted-folder rule
    /// (committed server-side without review) rather than accepted by the
    /// user. Drives the History badge and the per-pairing auto-accept budget.
    pub auto_accepted: bool,
    /// Agent provenance (plaintext, optional): the model that produced the
    /// proposal and a one-line `prompt_hint` of why. Surfaced in History; not
    /// vault content.
    pub model: Option<String>,
    pub prompt_hint: Option<String>,
    /// Opaque, agent-minted id for the run that produced this proposal. Carried
    /// so the reviewed-accept path can stamp it onto the accepting op.
    pub session_id: Option<String>,
    /// The snapshot the agent had read when it wrote this. `None` for a
    /// new-note proposal (there is no base) and for rows minted before the
    /// column existed.
    pub base_snapshot_id: Option<String>,
}

pub async fn insert(
    executor: impl Executor<'_, Database = sqlx::Sqlite>,
    row: &ProposalRow,
) -> Result<(), DbError> {
    sqlx::query(
        "INSERT INTO proposals \
         (proposal_id, account_id, target_note_id, pairing_id, body_ciphertext, \
          nonce, associated_data, status, resolution_reason_ciphertext, \
          created_at, resolved_at, auto_accepted, \
          model, prompt_hint, session_id, base_snapshot_id) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&row.proposal_id)
    .bind(&row.account_id)
    .bind(&row.target_note_id)
    .bind(&row.pairing_id)
    .bind(&row.body_ciphertext)
    .bind(&row.nonce)
    .bind(&row.associated_data)
    .bind(row.status)
    .bind(&row.resolution_reason_ciphertext)
    .bind(&row.created_at)
    .bind(&row.resolved_at)
    .bind(row.auto_accepted)
    .bind(&row.model)
    .bind(&row.prompt_hint)
    .bind(&row.session_id)
    .bind(&row.base_snapshot_id)
    .execute(executor)
    .await?;
    Ok(())
}

/// How many of an account's proposals from one pairing wait for review now:
/// the count a "waiting" notification shows.
pub async fn count_pending_for_pairing(
    pool: &DbPool,
    account_id: &str,
    pairing_id: &str,
) -> Result<i64, DbError> {
    Ok(sqlx::query_scalar(
        "SELECT COUNT(*) FROM proposals \
         WHERE account_id = ? AND status = ? AND pairing_id = ?",
    )
    .bind(account_id)
    .bind(ProposalStatus::Pending)
    .bind(pairing_id)
    .fetch_one(pool)
    .await?)
}

/// Count proposals auto-accepted for a pairing with `resolved_at >= since`.
/// Feeds the per-pairing auto-accept rate budget: past the cap, further
/// trusted-folder proposals fall back to the pending queue instead of being
/// committed unreviewed, so an unbounded agent stream can't flood the vault.
pub async fn count_auto_accepted_since(
    executor: impl Executor<'_, Database = sqlx::Sqlite>,
    pairing_id: &str,
    since: &str,
) -> Result<i64, DbError> {
    let count: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM proposals \
         WHERE pairing_id = ? AND auto_accepted = 1 AND resolved_at >= ?",
    )
    .bind(pairing_id)
    .bind(since)
    .fetch_one(executor)
    .await?;
    Ok(count)
}

pub async fn get_by_id(
    executor: impl Executor<'_, Database = sqlx::Sqlite>,
    proposal_id: &str,
    account_id: &str,
) -> Result<Option<ProposalRow>, DbError> {
    let row = sqlx::query_as::<_, ProposalRow>(
        "SELECT * FROM proposals WHERE proposal_id = ? AND account_id = ?",
    )
    .bind(proposal_id)
    .bind(account_id)
    .fetch_optional(executor)
    .await?;
    Ok(row)
}

const LIST_BY_STATUS_SQL: &str = "SELECT * FROM proposals \
     WHERE account_id = ? AND status = ? \
     ORDER BY created_at DESC";

pub async fn list_for_account(
    pool: &DbPool,
    account_id: &str,
    status: Option<ProposalStatus>,
) -> Result<Vec<ProposalRow>, DbError> {
    let rows = if let Some(status) = status {
        sqlx::query_as::<_, ProposalRow>(LIST_BY_STATUS_SQL)
            .bind(account_id)
            .bind(status)
            .fetch_all(pool)
            .await?
    } else {
        sqlx::query_as::<_, ProposalRow>(
            "SELECT * FROM proposals WHERE account_id = ? ORDER BY created_at DESC",
        )
        .bind(account_id)
        .fetch_all(pool)
        .await?
    };
    Ok(rows)
}

/// The ids are chosen from the index alone, so only the rows returned have their
/// bodies read, however long the account's history is. They are the most recently
/// resolved, so the cut cannot hide what was just dealt with. They are returned in
/// the order of the full list: newest made first, then status, then as inserted.
const LIST_RESOLVED_SQL: &str = "SELECT * FROM proposals WHERE rowid IN ( \
         SELECT rowid FROM proposals \
         WHERE account_id = ? AND status <> 'pending' \
         ORDER BY resolved_at DESC, created_at DESC, rowid DESC LIMIT ? \
     ) ORDER BY created_at DESC, status, rowid";

/// At most `limit` proposals that are no longer pending (see `LIST_RESOLVED_SQL`).
pub async fn list_resolved(
    pool: &DbPool,
    account_id: &str,
    limit: i64,
) -> Result<Vec<ProposalRow>, DbError> {
    Ok(sqlx::query_as::<_, ProposalRow>(LIST_RESOLVED_SQL)
        .bind(account_id)
        .bind(limit)
        .fetch_all(pool)
        .await?)
}

/// Transition a proposal from `from` to a new status, gated by `account_id`
/// so a caller can't resolve someone else's proposal, and by `from` so a
/// resolve cannot overwrite a status another write set first. Returns `true`
/// if the row was modified. Always forgets the note the proposal became: an
/// undone one must outlive that note, and an accept names it afterwards (see
/// `set_created_note`).
pub async fn update_status(
    executor: impl Executor<'_, Database = sqlx::Sqlite>,
    proposal_id: &str,
    account_id: &str,
    from: ProposalStatus,
    status: ProposalStatus,
    resolved_at: Option<&str>,
    resolution_reason_ciphertext: Option<&str>,
) -> Result<bool, DbError> {
    let result = sqlx::query(
        "UPDATE proposals \
         SET status = ?, resolved_at = ?, resolution_reason_ciphertext = ?, \
             created_note_id = NULL \
         WHERE proposal_id = ? AND account_id = ? AND status = ?",
    )
    .bind(status)
    .bind(resolved_at)
    .bind(resolution_reason_ciphertext)
    .bind(proposal_id)
    .bind(account_id)
    .bind(from)
    .execute(executor)
    .await?;
    Ok(result.rows_affected() > 0)
}

/// Name the note an accepted new-note proposal became, in the transaction that
/// accepts it, so that erasing the note erases the proposal too. The next
/// change of status clears it.
pub async fn set_created_note(
    executor: impl Executor<'_, Database = sqlx::Sqlite>,
    proposal_id: &str,
    note_id: &str,
) -> Result<(), DbError> {
    sqlx::query("UPDATE proposals SET created_note_id = ? WHERE proposal_id = ?")
        .bind(note_id)
        .bind(proposal_id)
        .execute(executor)
        .await?;
    Ok(())
}

/// Whether a proposal is one to move a note.
pub async fn is_move(
    executor: impl Executor<'_, Database = sqlx::Sqlite>,
    proposal_id: &str,
    account_id: &str,
) -> Result<bool, DbError> {
    let found: Option<bool> = sqlx::query_scalar(
        "SELECT is_move FROM proposals WHERE proposal_id = ? AND account_id = ?",
    )
    .bind(proposal_id)
    .bind(account_id)
    .fetch_optional(executor)
    .await?;
    Ok(found.unwrap_or(false))
}

/// Record that a proposal is a move, in the transaction that files it.
pub async fn set_move(
    executor: impl Executor<'_, Database = sqlx::Sqlite>,
    proposal_id: &str,
) -> Result<(), DbError> {
    sqlx::query("UPDATE proposals SET is_move = 1 WHERE proposal_id = ?")
        .bind(proposal_id)
        .execute(executor)
        .await?;
    Ok(())
}

/// Record what an undo of a move needs, in the transaction that accepts it, or
/// nothing once it waits again.
pub async fn set_move_undo(
    executor: impl Executor<'_, Database = sqlx::Sqlite>,
    proposal_id: &str,
    undo_meta: Option<&str>,
) -> Result<(), DbError> {
    sqlx::query("UPDATE proposals SET undo_meta = ? WHERE proposal_id = ?")
        .bind(undo_meta)
        .bind(proposal_id)
        .execute(executor)
        .await?;
    Ok(())
}

/// Every condition is in the delete itself, so a proposal an undo reopens as
/// the clean-up runs is not taken. Written as `idx_proposals_settled` is, or it
/// would not be used.
const DELETE_SETTLED_SQL: &str = "DELETE FROM proposals WHERE rowid IN ( \
         SELECT rowid FROM proposals \
         WHERE status <> 'pending' AND COALESCE(resolved_at, created_at) < ? \
         LIMIT ?)";

/// Delete at most `limit` proposals accepted or discarded before `before` (ISO
/// 8601), over all accounts, and say how many went. Never a pending one. The
/// caller repeats it until fewer than `limit` go.
pub async fn delete_settled_batch(pool: &DbPool, before: &str, limit: u32) -> Result<u64, DbError> {
    Ok(sqlx::query(DELETE_SETTLED_SQL)
        .bind(before)
        .bind(limit)
        .execute(pool)
        .await?
        .rows_affected())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pairings::{self, tests::pool_with_account};

    fn proposal_sample(
        proposal_id: &str,
        account_id: &str,
        pairing_id: &str,
        status: ProposalStatus,
    ) -> ProposalRow {
        ProposalRow {
            proposal_id: proposal_id.into(),
            account_id: account_id.into(),
            target_note_id: None,
            pairing_id: pairing_id.into(),
            body_ciphertext: "envelope".into(),
            nonce: String::new(),
            associated_data: "ad".into(),
            status,
            resolution_reason_ciphertext: None,
            created_at: "2026-05-23T00:00:00Z".into(),
            resolved_at: None,
            auto_accepted: false,
            model: None,
            prompt_hint: None,
            session_id: None,
            base_snapshot_id: None,
        }
    }

    async fn setup_with_pairing() -> DbPool {
        let pool = pool_with_account("ACRN-PROP").await;
        pairings::insert_for_tests(&pool, "pair_p", "ACRN-PROP", "2026-05-23T00:00:00Z")
            .await
            .unwrap();
        pool
    }

    #[tokio::test]
    async fn insert_and_get() {
        let pool = setup_with_pairing().await;
        insert(
            &pool,
            &proposal_sample("prop_a", "ACRN-PROP", "pair_p", ProposalStatus::Pending),
        )
        .await
        .unwrap();
        let got = get_by_id(&pool, "prop_a", "ACRN-PROP")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(got.status, ProposalStatus::Pending);
        assert!(got.base_snapshot_id.is_none());
    }

    #[tokio::test]
    async fn round_trips_base_snapshot() {
        let pool = setup_with_pairing().await;
        let mut row = proposal_sample("prop_base", "ACRN-PROP", "pair_p", ProposalStatus::Pending);
        row.target_note_id = Some("note_target".into());
        row.base_snapshot_id = Some("snap_monday".into());
        insert(&pool, &row).await.unwrap();
        let got = get_by_id(&pool, "prop_base", "ACRN-PROP")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(got.base_snapshot_id.as_deref(), Some("snap_monday"));
    }

    #[tokio::test]
    async fn list_filters_by_status() {
        let pool = setup_with_pairing().await;
        insert(
            &pool,
            &proposal_sample("prop_pend", "ACRN-PROP", "pair_p", ProposalStatus::Pending),
        )
        .await
        .unwrap();
        insert(
            &pool,
            &proposal_sample("prop_acc", "ACRN-PROP", "pair_p", ProposalStatus::Accepted),
        )
        .await
        .unwrap();

        let pending = list_for_account(&pool, "ACRN-PROP", Some(ProposalStatus::Pending))
            .await
            .unwrap();
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].proposal_id, "prop_pend");

        let all = list_for_account(&pool, "ACRN-PROP", None).await.unwrap();
        assert_eq!(all.len(), 2);
    }

    #[tokio::test]
    async fn the_pending_query_does_not_return_resolved_rows() {
        let pool = setup_with_pairing().await;
        for (id, status) in [
            ("prop_p", ProposalStatus::Pending),
            ("prop_a", ProposalStatus::Accepted),
            ("prop_r", ProposalStatus::Rejected),
            ("prop_d", ProposalStatus::Dismissed),
        ] {
            insert(&pool, &proposal_sample(id, "ACRN-PROP", "pair_p", status))
                .await
                .unwrap();
        }

        let pending = list_for_account(&pool, "ACRN-PROP", Some(ProposalStatus::Pending))
            .await
            .unwrap();

        let ids: Vec<&str> = pending.iter().map(|p| p.proposal_id.as_str()).collect();
        assert_eq!(ids, ["prop_p"]);
    }

    #[tokio::test]
    async fn list_resolved_is_newest_first_limited_and_skips_pending() {
        let pool = setup_with_pairing().await;
        let rows = [
            ("prop_old", ProposalStatus::Accepted, "2026-05-01T00:00:00Z"),
            ("prop_mid", ProposalStatus::Rejected, "2026-05-02T00:00:00Z"),
            (
                "prop_new",
                ProposalStatus::Dismissed,
                "2026-05-03T00:00:00Z",
            ),
            ("prop_p", ProposalStatus::Pending, "2026-05-04T00:00:00Z"),
        ];
        for (id, status, at) in rows {
            let mut row = proposal_sample(id, "ACRN-PROP", "pair_p", status);
            row.created_at = at.into();
            insert(&pool, &row).await.unwrap();
        }

        let listed = list_resolved(&pool, "ACRN-PROP", 2).await.unwrap();

        let ids: Vec<&str> = listed.iter().map(|p| p.proposal_id.as_str()).collect();
        assert_eq!(ids, ["prop_new", "prop_mid"]);
        assert!(list_resolved(&pool, "ACRN-SOMEONE-ELSE", 2)
            .await
            .unwrap()
            .is_empty());
    }

    /// The cut to `limit` must not hide what was just dealt with, which may have
    /// waited a long time. The list still reads oldest-made last, as it always has.
    #[tokio::test]
    async fn list_resolved_keeps_what_was_resolved_last_however_old() {
        let pool = setup_with_pairing().await;
        let rows = [
            (
                "prop_waited",
                "2026-05-01T00:00:00Z",
                "2026-06-09T00:00:00Z",
            ),
            ("prop_mid", "2026-05-02T00:00:00Z", "2026-05-03T00:00:00Z"),
            ("prop_new", "2026-05-03T00:00:00Z", "2026-05-04T00:00:00Z"),
        ];
        for (id, made, resolved) in rows {
            let mut row = proposal_sample(id, "ACRN-PROP", "pair_p", ProposalStatus::Rejected);
            row.created_at = made.into();
            row.resolved_at = Some(resolved.into());
            insert(&pool, &row).await.unwrap();
        }

        let listed = list_resolved(&pool, "ACRN-PROP", 2).await.unwrap();

        let ids: Vec<&str> = listed.iter().map(|p| p.proposal_id.as_str()).collect();
        assert_eq!(ids, ["prop_new", "prop_waited"]);
    }

    /// Below the limit the list is what reading everything and dropping the pending
    /// rows returned, down to the order of proposals made in the same instant.
    #[tokio::test]
    async fn list_resolved_keeps_the_order_of_the_full_list_among_ties() {
        let pool = setup_with_pairing().await;
        let rows = [
            ("prop_1", ProposalStatus::Rejected),
            ("prop_2", ProposalStatus::Accepted),
            ("prop_3", ProposalStatus::Pending),
            ("prop_4", ProposalStatus::Dismissed),
            ("prop_5", ProposalStatus::Accepted),
            ("prop_6", ProposalStatus::Rejected),
        ];
        for (id, status) in rows {
            let mut row = proposal_sample(id, "ACRN-PROP", "pair_p", status);
            row.created_at = "2026-05-01T00:00:00Z".into();
            insert(&pool, &row).await.unwrap();
        }

        let full: Vec<String> = list_for_account(&pool, "ACRN-PROP", None)
            .await
            .unwrap()
            .into_iter()
            .filter(|p| p.status != ProposalStatus::Pending)
            .map(|p| p.proposal_id)
            .collect();
        let listed: Vec<String> = list_resolved(&pool, "ACRN-PROP", 200)
            .await
            .unwrap()
            .into_iter()
            .map(|p| p.proposal_id)
            .collect();

        assert_eq!(listed, full);
    }

    async fn ids(pool: &DbPool) -> Vec<String> {
        sqlx::query_scalar("SELECT proposal_id FROM proposals ORDER BY proposal_id")
            .fetch_all(pool)
            .await
            .unwrap()
    }

    /// A note goes for good with every proposal about it, by hand or when the
    /// trash is cleaned up: edits to it whatever became of them, and the
    /// accepted proposal it was made from. No other note's go, nor another
    /// account's, and the stored figure stays right.
    #[tokio::test]
    async fn erasing_a_note_erases_its_proposals_and_no_others() {
        for by_hand in [true, false] {
            let pool = setup_with_pairing().await;
            crate::accounts::insert(&pool, &crate::accounts::tests::sample("ACRN-OTHR"))
                .await
                .unwrap();
            pairings::insert_for_tests(&pool, "pair_o", "ACRN-OTHR", "2026-05-23T00:00:00Z")
                .await
                .unwrap();
            for (id, trashed) in [("gone", true), ("kept", false)] {
                let mut note = crate::notes::tests::note_sample(id, "ACRN-PROP");
                note.deleted_at = trashed.then(|| "2026-06-01T00:00:00Z".into());
                crate::notes::insert(&pool, &note).await.unwrap();
            }
            use ProposalStatus::{Accepted, Dismissed, Pending, Rejected};
            // (proposal, status, the note it edits, the note it became, erased)
            let rows = [
                ("a_waiting", Pending, Some("gone"), None, true),
                ("b_accepted", Accepted, Some("gone"), None, true),
                ("c_rejected", Rejected, Some("gone"), None, true),
                ("d_dismissed", Dismissed, Some("gone"), None, true),
                ("e_made_it", Accepted, None, Some("gone"), true),
                ("f_undone", Pending, None, Some("gone"), false),
                ("g_other_note", Pending, Some("kept"), None, false),
                ("h_made_other", Accepted, None, Some("kept"), false),
                ("i_unknown", Accepted, None, None, false),
            ];
            for (id, status, target, made, _) in rows {
                for (account, pairing, prefix) in [
                    ("ACRN-PROP", "pair_p", ""),
                    ("ACRN-OTHR", "pair_o", "other_"),
                ] {
                    let id = format!("{prefix}{id}");
                    let mut row = proposal_sample(&id, account, pairing, status);
                    row.target_note_id = target.map(String::from);
                    insert(&pool, &row).await.unwrap();
                    if let Some(made) = made {
                        set_created_note(&pool, &id, made).await.unwrap();
                    }
                    if status == Accepted && target.is_some() {
                        set_move(&pool, &id).await.unwrap();
                        set_move_undo(&pool, &id, Some("undo")).await.unwrap();
                    }
                }
            }

            if by_hand {
                assert!(crate::sealed::purge_note(&pool, "ACRN-PROP", "gone", 0)
                    .await
                    .unwrap());
            } else {
                let swept = crate::trash::sweep(&pool, "2026-07-01T00:00:00Z").await;
                assert_eq!(swept.unwrap().notes_purged, 1);
            }

            let mut expected: Vec<String> = rows
                .iter()
                .flat_map(|(id, .., erased)| {
                    let own = (!erased).then(|| id.to_string());
                    own.into_iter().chain([format!("other_{id}")])
                })
                .collect();
            expected.sort();
            assert_eq!(ids(&pool).await, expected, "by hand: {by_hand}");
            for account in ["ACRN-PROP", "ACRN-OTHR"] {
                assert_eq!(
                    crate::billing::stored_usage(&pool, account).await.unwrap(),
                    crate::billing::storage_bytes(&pool, account).await.unwrap(),
                    "{account}"
                );
            }
        }
    }

    /// A database filled before the proposals were ever erased: each snapshot
    /// an accept wrote takes its agent, a new note that landed is tied to its
    /// proposal where only one can be meant, what was left of notes long gone
    /// goes, and what waits on a living note stays as it was.
    #[tokio::test]
    async fn the_migration_moves_what_history_needs_and_clears_leftovers() {
        let pool = crate::pool::tests::bare_pool().await;
        crate::pool::run_migrations_through(&pool, 47)
            .await
            .unwrap();
        sqlx::raw_sql(
            "INSERT INTO accounts (account_id, passphrase_hash, kdf_params, created_at) \
               VALUES ('A', 'h', '{}', 't'); \
             INSERT INTO mcp_pairings (pairing_id, account_id, label, created_at) \
               VALUES ('p', 'A', 'l', 't'), ('q', 'A', 'l', 't'); \
             INSERT INTO notes (note_id, account_id, created_at, updated_at, origin_pairing_id) \
               VALUES ('n', 'A', '1', '1', NULL), ('landed', 'A', '5', '5', 'p'), \
                      ('twin1', 'A', '6', '6', 'p'), ('twin2', 'A', '6', '6', 'p'), \
                      ('others', 'A', '7', '7', 'q'); \
             INSERT INTO snapshots (snapshot_id, note_id, payload, created_at, body_of) VALUES \
               ('mine', 'n', 'text', '1', NULL), ('edit', 'n', 'text', '2', NULL), \
               ('shared', 'n', 'text', '3', 'edit'), ('rejected_at', 'n', 'text', '4', NULL), \
               ('first', 'landed', 'text', '5', NULL); \
             INSERT INTO proposals (proposal_id, account_id, pairing_id, target_note_id, \
                                    body_ciphertext, status, created_at, resolved_at, \
                                    auto_accepted, model) VALUES \
               ('edited', 'A', 'p', 'n', 'body', 'accepted', '1', '2', 0, 'm'), \
               ('rejected', 'A', 'p', 'n', 'body', 'rejected', '1', '4', 0, 'm'), \
               ('waiting', 'A', 'p', 'n', 'body', 'pending', '1', NULL, 0, 'm'), \
               ('waiting_new', 'A', 'p', NULL, 'body', 'pending', '1', NULL, 0, 'm'), \
               ('made', 'A', 'p', NULL, 'body', 'accepted', '5', '5', 1, 'm'), \
               ('made_twin', 'A', 'p', NULL, 'body', 'accepted', '6', '6', 1, 'm'), \
               ('made_other', 'A', 'p', NULL, 'body', 'accepted', '7', '7', 1, 'm'), \
               ('reviewed', 'A', 'p', NULL, 'body', 'accepted', '5', '5', 0, 'm'), \
               ('left_waiting', 'A', 'p', 'gone', 'body', 'pending', '1', NULL, 0, 'm'), \
               ('left_accepted', 'A', 'p', 'gone', 'body', 'accepted', '1', '2', 0, 'm');",
        )
        .execute(&pool)
        .await
        .unwrap();

        crate::pool::run_migrations_through(&pool, 48)
            .await
            .unwrap();

        let stamped: Vec<(String, String, String)> = sqlx::query_as(
            "SELECT snapshot_id, origin_pairing_id, origin_model FROM snapshots \
             WHERE origin_pairing_id IS NOT NULL OR origin_model IS NOT NULL",
        )
        .fetch_all(&pool)
        .await
        .unwrap();
        assert_eq!(stamped, [("edit".into(), "p".into(), "m".into())]);
        let kept: Vec<(String, String, Option<String>)> = sqlx::query_as(
            "SELECT proposal_id, status, created_note_id FROM proposals ORDER BY proposal_id",
        )
        .fetch_all(&pool)
        .await
        .unwrap();
        let row = |id: &str, status: &str, made: Option<&str>| {
            (id.to_string(), status.to_string(), made.map(String::from))
        };
        assert_eq!(
            kept,
            [
                row("edited", "accepted", None),
                row("made", "accepted", Some("landed")),
                row("made_other", "accepted", None),
                row("made_twin", "accepted", None),
                row("rejected", "rejected", None),
                row("reviewed", "accepted", None),
                row("waiting", "pending", None),
                row("waiting_new", "pending", None),
            ]
        );
        assert_eq!(
            crate::billing::stored_usage(&pool, "A").await.unwrap(),
            crate::billing::storage_bytes(&pool, "A").await.unwrap()
        );
    }

    /// What was filed before moves existed is no move, waits or not as it did,
    /// and costs what it did.
    #[tokio::test]
    async fn the_move_migration_leaves_what_is_there_alone() {
        let pool = crate::pool::tests::bare_pool().await;
        crate::pool::run_migrations_through(&pool, 48)
            .await
            .unwrap();
        sqlx::raw_sql(
            "INSERT INTO accounts (account_id, passphrase_hash, kdf_params, created_at) \
               VALUES ('A', 'h', '{}', 't'); \
             INSERT INTO mcp_pairings (pairing_id, account_id, label, created_at) \
               VALUES ('p', 'A', 'l', 't'); \
             INSERT INTO notes (note_id, account_id, created_at, updated_at) \
               VALUES ('n', 'A', '1', '1'); \
             INSERT INTO proposals (proposal_id, account_id, pairing_id, target_note_id, \
                                    body_ciphertext, meta, seal_key, status, created_at, \
                                    resolved_at, auto_accepted) VALUES \
               ('landed', 'A', 'p', 'n', 'body', 'meta', 1, 'accepted', '1', '2', 1), \
               ('waiting', 'A', 'p', 'n', 'body', 'meta', 1, 'pending', '1', NULL, 0);",
        )
        .execute(&pool)
        .await
        .unwrap();
        const ROWS: &str = "SELECT proposal_id, status, meta, auto_accepted, resolved_at \
                            FROM proposals ORDER BY proposal_id";
        type Row = (String, String, String, bool, Option<String>);
        let before: Vec<Row> = sqlx::query_as(ROWS).fetch_all(&pool).await.unwrap();
        let stored = crate::billing::stored_usage(&pool, "A").await.unwrap();

        crate::pool::run_migrations(&pool).await.unwrap();

        let after: Vec<Row> = sqlx::query_as(ROWS).fetch_all(&pool).await.unwrap();
        assert_eq!(after, before);
        for id in ["landed", "waiting"] {
            assert!(!is_move(&pool, id, "A").await.unwrap());
        }
        assert_eq!(
            crate::billing::stored_usage(&pool, "A").await.unwrap(),
            stored
        );
        assert_eq!(
            crate::billing::storage_bytes(&pool, "A").await.unwrap(),
            stored
        );
    }

    async fn plan(pool: &DbPool, sql: &str) -> Vec<String> {
        let rows: Vec<(i64, i64, i64, String)> =
            sqlx::query_as(&format!("EXPLAIN QUERY PLAN {sql}"))
                .bind("ACRN-PROP")
                .fetch_all(pool)
                .await
                .unwrap();
        rows.into_iter().map(|row| row.3).collect()
    }

    /// `status` and `created_at` sit after the body in the row, so a table scan
    /// reads every body to reach them. Choosing the rows comes from the index.
    #[tokio::test]
    async fn the_resolved_query_chooses_rows_from_the_index_alone() {
        let pool = setup_with_pairing().await;
        let details = plan(&pool, LIST_RESOLVED_SQL).await;
        assert!(
            details
                .iter()
                .any(|d| d.contains("COVERING INDEX idx_proposals_resolved_newest")),
            "{details:?}"
        );
    }

    /// The clean-up finds its rows by time, and a purge finds a note's, without
    /// reading every proposal's body.
    #[tokio::test]
    async fn deleting_proposals_finds_them_by_index() {
        let pool = setup_with_pairing().await;
        let (trigger,): (String,) = sqlx::query_as(
            "SELECT sql FROM sqlite_master WHERE name = 'erase_proposals_with_note'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        let body = trigger.split_once("BEGIN").unwrap().1;
        let body = body
            .replace("OLD.note_id", "?1")
            .replace("OLD.account_id", "'a'");
        let deletes: Vec<&str> = body.split(';').collect();
        for (sql, index) in [
            (DELETE_SETTLED_SQL, "idx_proposals_settled"),
            (deletes[0], "idx_proposals_target"),
            (deletes[1], "idx_proposals_created_note"),
        ] {
            let details = plan(&pool, sql).await;
            assert!(details.iter().any(|d| d.contains(index)), "{details:?}");
            assert!(!details.iter().any(|d| d.contains("SCAN")), "{details:?}");
        }
    }

    /// The new index must not tempt the pending list into walking the history.
    #[tokio::test]
    async fn the_pending_query_uses_the_status_index() {
        let pool = setup_with_pairing().await;
        let details = plan(&pool, LIST_BY_STATUS_SQL).await;
        assert!(
            details
                .iter()
                .any(|d| d.contains("idx_proposals_account_status")),
            "{details:?}"
        );
    }

    #[tokio::test]
    async fn update_status_refuses_a_row_no_longer_in_the_expected_status() {
        let pool = setup_with_pairing().await;
        let mut row = proposal_sample("prop_g", "ACRN-PROP", "pair_p", ProposalStatus::Accepted);
        row.resolved_at = Some("2026-05-24T00:00:00Z".into());
        insert(&pool, &row).await.unwrap();

        // A reject that read `pending` before the accept landed.
        assert!(!update_status(
            &pool,
            "prop_g",
            "ACRN-PROP",
            ProposalStatus::Pending,
            ProposalStatus::Rejected,
            Some("2026-05-24T00:00:05Z"),
            None,
        )
        .await
        .unwrap());

        let got = get_by_id(&pool, "prop_g", "ACRN-PROP")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(got.status, ProposalStatus::Accepted);
        assert_eq!(got.resolved_at.as_deref(), Some("2026-05-24T00:00:00Z"));
    }

    #[tokio::test]
    async fn update_status_requires_owning_account() {
        let pool = setup_with_pairing().await;
        // Second account so we can attempt cross-account update.
        crate::accounts::insert(&pool, &crate::accounts::tests::sample("ACRN-OTHR"))
            .await
            .unwrap();

        insert(
            &pool,
            &proposal_sample("prop_u", "ACRN-PROP", "pair_p", ProposalStatus::Pending),
        )
        .await
        .unwrap();

        // Wrong account: no rows modified.
        assert!(!update_status(
            &pool,
            "prop_u",
            "ACRN-OTHR",
            ProposalStatus::Pending,
            ProposalStatus::Rejected,
            Some("2026-05-24T00:00:00Z"),
            Some("reason"),
        )
        .await
        .unwrap());

        // Owner: succeeds.
        assert!(update_status(
            &pool,
            "prop_u",
            "ACRN-PROP",
            ProposalStatus::Pending,
            ProposalStatus::Rejected,
            Some("2026-05-24T00:00:00Z"),
            Some("reason_enc"),
        )
        .await
        .unwrap());

        let got = get_by_id(&pool, "prop_u", "ACRN-PROP")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(got.status, ProposalStatus::Rejected);
        assert_eq!(got.resolved_at.as_deref(), Some("2026-05-24T00:00:00Z"));
    }
}
