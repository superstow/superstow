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
    pub hints_json: Option<String>,
    /// `true` when this proposal was auto-accepted by a trusted-folder rule
    /// (committed server-side without review) rather than accepted by the
    /// user. Drives the History badge and the per-pairing auto-accept budget.
    pub auto_accepted: bool,
    /// The agent's proposed frontmatter as a JSON object string. `None` = none
    /// supplied. Plaintext (routing-visible, same posture as notes.frontmatter).
    pub frontmatter_json: Option<String>,
    /// The agent's proposed destination path, for new-note proposals (an edit
    /// lands wherever its target note already lives). `None` = not supplied.
    /// Plaintext, same posture as `notes.path`: it is what the review surface
    /// shows and what accept files the note under.
    pub path: Option<String>,
    /// Agent provenance (plaintext, optional): the model that produced the
    /// proposal, a one-line `prompt_hint` of why, and a short human `summary`
    /// for the queue card. Surfaced in History; not vault content.
    pub model: Option<String>,
    pub prompt_hint: Option<String>,
    pub summary: Option<String>,
    /// Opaque, agent-minted id for the run that produced this proposal. Carried
    /// so the reviewed-accept path can stamp it onto the accepting op.
    pub session_id: Option<String>,
    /// The snapshot the agent had read when it wrote this. `None` for a
    /// new-note proposal (there is no base) and for rows minted before the
    /// column existed.
    pub base_snapshot_id: Option<String>,
    /// Which key `body_ciphertext` opens under. `"content"` on the local
    /// loopback; `"shared"` for a body an agent sealed off this machine.
    pub sealed_under: String,
}

/// Which key a proposal's body opens under — the two-value fact the
/// `sealed_under` column records as a string. An enum at the comparison
/// sites so a typo'd literal cannot silently mean "decrypt under the wrong
/// key"; unknown stored values are refused by [`ProposalRow::sealed_under`]
/// rather than guessed at.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SealedUnder {
    Content,
    Shared,
}

impl SealedUnder {
    pub const fn as_str(self) -> &'static str {
        match self {
            SealedUnder::Content => "content",
            SealedUnder::Shared => "shared",
        }
    }

    pub fn from_value(value: &str) -> Option<Self> {
        match value {
            "content" => Some(SealedUnder::Content),
            "shared" => Some(SealedUnder::Shared),
            _ => None,
        }
    }
}

/// Loopback proposals, and every row that predates the column.
pub const SEALED_UNDER_CONTENT: &str = SealedUnder::Content.as_str();
/// Bodies sealed under the derived shared key, i.e. ones an agent sealed off
/// this machine.
pub const SEALED_UNDER_SHARED: &str = SealedUnder::Shared.as_str();

impl ProposalRow {
    /// The stored value, parsed. `None` for a stored string that is neither
    /// seal — corrupt data, not a key this vault recognises; callers refuse
    /// rather than guess.
    pub fn sealed_under(&self) -> Option<SealedUnder> {
        SealedUnder::from_value(&self.sealed_under)
    }
}

pub async fn insert(
    executor: impl Executor<'_, Database = sqlx::Sqlite>,
    row: &ProposalRow,
) -> Result<(), DbError> {
    sqlx::query(
        "INSERT INTO proposals \
         (proposal_id, account_id, target_note_id, pairing_id, body_ciphertext, \
          nonce, associated_data, status, resolution_reason_ciphertext, \
          created_at, resolved_at, auto_accepted, frontmatter_json, \
          model, prompt_hint, summary, session_id, \
          base_snapshot_id, sealed_under, path) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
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
    .bind(&row.frontmatter_json)
    .bind(&row.model)
    .bind(&row.prompt_hint)
    .bind(&row.summary)
    .bind(&row.session_id)
    .bind(&row.base_snapshot_id)
    .bind(&row.sealed_under)
    .bind(&row.path)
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
    pool: &DbPool,
    pairing_id: &str,
    since: &str,
) -> Result<i64, DbError> {
    let count: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM proposals \
         WHERE pairing_id = ? AND auto_accepted = 1 AND resolved_at >= ?",
    )
    .bind(pairing_id)
    .bind(since)
    .fetch_one(pool)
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
/// if the row was modified.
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
         SET status = ?, resolved_at = ?, resolution_reason_ciphertext = ? \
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

pub async fn set_hints(
    executor: impl Executor<'_, Database = sqlx::Sqlite>,
    proposal_id: &str,
    account_id: &str,
    hints_json: &str,
) -> Result<(), DbError> {
    sqlx::query("UPDATE proposals SET hints_json = ? WHERE proposal_id = ? AND account_id = ?")
        .bind(hints_json)
        .bind(proposal_id)
        .bind(account_id)
        .execute(executor)
        .await?;
    Ok(())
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
            path: None,
            pairing_id: pairing_id.into(),
            body_ciphertext: "envelope".into(),
            nonce: String::new(),
            associated_data: "ad".into(),
            status,
            resolution_reason_ciphertext: None,
            created_at: "2026-05-23T00:00:00Z".into(),
            resolved_at: None,
            hints_json: None,
            auto_accepted: false,
            frontmatter_json: None,
            model: None,
            prompt_hint: None,
            summary: None,
            session_id: None,
            base_snapshot_id: None,
            sealed_under: SEALED_UNDER_CONTENT.into(),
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
        assert_eq!(got.sealed_under, SEALED_UNDER_CONTENT);
        assert!(got.base_snapshot_id.is_none());
    }

    #[tokio::test]
    async fn round_trips_base_snapshot_and_sealed_under() {
        let pool = setup_with_pairing().await;
        let mut row = proposal_sample("prop_base", "ACRN-PROP", "pair_p", ProposalStatus::Pending);
        row.target_note_id = Some("note_target".into());
        row.base_snapshot_id = Some("snap_monday".into());
        row.sealed_under = SEALED_UNDER_SHARED.into();
        insert(&pool, &row).await.unwrap();
        let got = get_by_id(&pool, "prop_base", "ACRN-PROP")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(got.base_snapshot_id.as_deref(), Some("snap_monday"));
        assert_eq!(got.sealed_under, SEALED_UNDER_SHARED);
    }

    /// The proposed destination survives the write, because accept reads it
    /// back to decide where the note is filed.
    #[tokio::test]
    async fn round_trips_the_proposed_path() {
        let pool = setup_with_pairing().await;
        let mut row = proposal_sample("prop_path", "ACRN-PROP", "pair_p", ProposalStatus::Pending);
        row.path = Some("work/notes/mcp-connection-test".into());
        insert(&pool, &row).await.unwrap();
        let got = get_by_id(&pool, "prop_path", "ACRN-PROP")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(got.path.as_deref(), Some("work/notes/mcp-connection-test"));
    }

    #[tokio::test]
    async fn round_trips_frontmatter() {
        let pool = setup_with_pairing().await;
        let mut row = proposal_sample("prop_fm", "ACRN-PROP", "pair_p", ProposalStatus::Pending);
        row.frontmatter_json = Some(r#"{"status":"proposed"}"#.into());
        insert(&pool, &row).await.unwrap();
        let got = get_by_id(&pool, "prop_fm", "ACRN-PROP")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            got.frontmatter_json.as_deref(),
            Some(r#"{"status":"proposed"}"#)
        );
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
