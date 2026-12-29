//! Deployment maintenance: liveness, the trash retention sweep and the
//! clean-up of settled proposals.
//!
//! The operations here are **not account-scoped**, unlike everything else
//! on the engine. That is deliberate, not an oversight: a liveness probe has no
//! caller identity, and the sweeps are global background jobs that delete what
//! has expired across every account. They live on the engine anyway so
//! adapters never need a database handle of their own — which is what lets the
//! engine be the single path to storage.
//!
//! The schedule stays with the caller, and so does the trash's retention
//! window: the composition root passes a computed cutoff.

use superstow_db::{
    ops, proposals,
    trash::{self, SweepResult},
};
use time::Duration;

use crate::error::EngineResult;
use crate::Engine;

/// How long a proposal is kept after it was accepted or discarded. Fixed, and
/// not the trash's window, which a server's operator can change: the privacy
/// page states this number.
const SETTLED_PROPOSAL_DAYS: i64 = 30;
/// How many rows one delete of the clean-up takes, each its own statement, so
/// other writes get in between. Every row can hold a whole note's text.
const BATCH: u32 = 200;

impl Engine {
    /// Whether the database answers. `false` rather than an error: a health
    /// endpoint reports liveness, it does not fail the request.
    pub async fn ping(&self) -> bool {
        superstow_db::ping(&self.db).await
    }

    /// Permanently purge notes trashed before `cutoff` (an ISO 8601
    /// timestamp), across all accounts. Cascades drop the purged notes'
    /// snapshots and ops, and their proposals go with them.
    ///
    /// The caller owns the retention policy and decides when to run this.
    pub async fn sweep_trash(&self, cutoff: &str) -> EngineResult<SweepResult> {
        Ok(trash::sweep(&self.db, cutoff).await?)
    }

    /// Delete proposals accepted or discarded more than
    /// `SETTLED_PROPOSAL_DAYS` ago, and the copies of their text accepts of the
    /// same age left in the op log, across all accounts. One still waiting for
    /// review stays, however old. Returns `(proposals, ops)` removed.
    pub async fn sweep_settled_proposals(&self) -> EngineResult<(u64, u64)> {
        let cutoff = crate::iso_in(-Duration::days(SETTLED_PROPOSAL_DAYS));
        let (mut settled, mut copies) = (0, 0);
        loop {
            let gone = proposals::delete_settled_batch(&self.db, &cutoff, BATCH).await?;
            settled += gone;
            if gone < u64::from(BATCH) {
                break;
            }
        }
        loop {
            let gone = ops::delete_accepted_batch(&self.db, &cutoff, BATCH).await?;
            copies += gone;
            if gone < u64::from(BATCH) {
                break;
            }
        }
        Ok((settled, copies))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use superstow_db::pool::test_pool;

    /// Settled more than 30 days ago goes, however it was settled, more of it
    /// than one batch takes; newer stays; and what waits for review stays
    /// however old. The accept's copy in the op log goes by the same rule, a
    /// person's own ops never.
    #[tokio::test]
    async fn the_clean_up_takes_only_what_was_settled_over_thirty_days_ago() {
        let engine = Engine::without_sink(test_pool().await);
        let days = |n: i64| crate::iso_in(-Duration::days(n));
        sqlx::raw_sql(&format!(
            "INSERT INTO accounts (account_id, passphrase_hash, kdf_params, created_at) \
               VALUES ('A', 'h', '{{}}', 't'); \
             INSERT INTO mcp_pairings (pairing_id, account_id, label, created_at) \
               VALUES ('p', 'A', 'l', 't'); \
             INSERT INTO notes (note_id, account_id, created_at, updated_at) \
               VALUES ('n', 'A', 't', 't'); \
             WITH RECURSIVE many(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM many WHERE i <= {BATCH}) \
             INSERT INTO proposals (proposal_id, account_id, pairing_id, body_ciphertext, status, \
                                    created_at, resolved_at) \
               SELECT 'many' || i, 'A', 'p', 'b', 'rejected', 't', '{}' FROM many;",
            days(40)
        ))
        .execute(&engine.db)
        .await
        .unwrap();
        // (status, made, settled, days ago; kept)
        let cases = [
            ("accepted", 90, Some(31), false),
            ("rejected", 90, Some(31), false),
            ("dismissed", 90, Some(31), false),
            ("accepted", 90, Some(29), true),
            ("rejected", 90, Some(29), true),
            // No time recorded: when it was made is all there is.
            ("rejected", 31, None, false),
            ("rejected", 29, None, true),
            ("pending", 900, None, true),
        ];
        for (i, (status, made, settled, _)) in cases.iter().enumerate() {
            sqlx::query(
                "INSERT INTO proposals (proposal_id, account_id, pairing_id, body_ciphertext, \
                                        status, created_at, resolved_at) \
                 VALUES (?, 'A', 'p', 'b', ?, ?, ?)",
            )
            .bind(format!("case{i}"))
            .bind(status)
            .bind(days(*made))
            .bind(settled.map(days))
            .execute(&engine.db)
            .await
            .unwrap();
        }
        for (id, pairing, age) in [
            ("accept_old", Some("p"), 31),
            ("accept_new", Some("p"), 29),
            ("person_old", None, 900),
        ] {
            sqlx::query(
                "INSERT INTO ops (op_id, note_id, account_id, kind, payload_ciphertext, \
                                  created_at, pairing_id) VALUES (?, 'n', 'A', 'k', 'b', ?, ?)",
            )
            .bind(id)
            .bind(days(age))
            .bind(pairing)
            .execute(&engine.db)
            .await
            .unwrap();
        }

        let swept = engine.sweep_settled_proposals().await.unwrap();

        let gone = cases.iter().filter(|(.., kept)| !kept).count() as u64;
        assert_eq!(swept, (u64::from(BATCH) + 1 + gone, 1));
        let ids = |sql: &'static str| sqlx::query_scalar::<_, String>(sql).fetch_all(&engine.db);
        let kept: Vec<String> = (0..cases.len())
            .filter(|i| cases[*i].3)
            .map(|i| format!("case{i}"))
            .collect();
        let left = ids("SELECT proposal_id FROM proposals ORDER BY proposal_id");
        assert_eq!(left.await.unwrap(), kept);
        let left = ids("SELECT op_id FROM ops ORDER BY op_id");
        assert_eq!(left.await.unwrap(), ["accept_new", "person_old"]);
    }
}
