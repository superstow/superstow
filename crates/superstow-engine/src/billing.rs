//! Plans, limits and paid time.
//!
//! Free and paid differ by hosted capacity and trusted writes, never by
//! privacy: the same app, with more room, more bridges, and agent writes to
//! trusted notes that land without review when paid. Time is prepaid and never
//! renews by itself; when it runs out the account falls back to the free
//! limits, and nothing is locked or deleted. Over the storage limit, writes
//! that add data are refused until there is room again.
//!
//! The limits are also in `fixtures/plans.json`, which the web app's pricing
//! table is tested against, so the two cannot quote differently.

use superstow_crypto::stored_passphrase_hash;
use superstow_db::{
    accounts,
    billing::{self, PaymentRow},
    history::{self, HistoryRetention, Thinning},
    DbError,
};
use time::{format_description::well_known::Rfc3339, Duration, Month, OffsetDateTime};

use crate::error::{EngineError, EngineResult};
use crate::Engine;

const MB: i64 = 1024 * 1024;
pub const FREE_STORAGE_BYTES: i64 = 100 * MB;
pub const PAID_STORAGE_BYTES: i64 = 5 * 1024 * MB;
pub const FREE_BRIDGES: i64 = 1;
/// The durations time is sold in.
pub const DURATIONS_MONTHS: [i64; 4] = [1, 3, 6, 12];

/// How long after paid time ends an account keeps the paid plan's rule for
/// earlier versions of a note, before the free plan's rule applies.
const LAPSED_HISTORY_GRACE_DAYS: i64 = 30;
/// Every earlier version this recent is kept, on every plan.
const HISTORY_KEEP_ALL_HOURS: i64 = 24;
/// Saves of one note less than this far apart are one editing session, which
/// keeps only its last version once it is older than a day.
const HISTORY_SESSION_GAP_MINUTES: i64 = 10;
/// How long the free plan keeps earlier versions (one per editing session).
const FREE_HISTORY_DAYS: i64 = 7;
/// How long paid time keeps one version per editing session.
const PAID_PER_SESSION_DAYS: i64 = 30;
/// How long paid time keeps earlier versions (one per day past the sessions).
const PAID_HISTORY_DAYS: i64 = 90;

/// The rule the history sweep thins earlier versions by.
pub const HISTORY_RETENTION: HistoryRetention = HistoryRetention {
    keep_all: Duration::hours(HISTORY_KEEP_ALL_HOURS),
    session_gap: Duration::minutes(HISTORY_SESSION_GAP_MINUTES),
    lapse_grace: Duration::days(LAPSED_HISTORY_GRACE_DAYS),
    free: Thinning {
        per_session: Duration::days(FREE_HISTORY_DAYS),
        per_day: Duration::days(FREE_HISTORY_DAYS),
    },
    paid: Thinning {
        per_session: Duration::days(PAID_PER_SESSION_DAYS),
        per_day: Duration::days(PAID_HISTORY_DAYS),
    },
};

/// An account's plan, as of now.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Plan {
    pub paid: bool,
    pub paid_through: Option<String>,
    /// `None`: no limit (paid bridges, or a server without plans).
    pub storage_limit: Option<i64>,
    /// `None`: no limit.
    pub bridge_limit: Option<i64>,
    /// An agent's write to a trusted note lands at once; otherwise it goes to
    /// review. Not the same as `paid`: a server without plans has this too.
    pub direct_writes: bool,
}

/// What an account uses against its plan.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Usage {
    pub storage_bytes: i64,
    pub bridges: i64,
}

/// A refunded order, as the payment provider reported it. The account and
/// duration are known when the refund carries the order's metadata.
#[derive(Debug, Clone)]
pub struct RefundedOrder {
    pub provider: &'static str,
    pub order_id: String,
    pub account_id: Option<String>,
    pub months: Option<i64>,
}

/// A paid order, as the payment provider reported it.
#[derive(Debug, Clone)]
pub struct PaidOrder {
    pub provider: &'static str,
    pub order_id: String,
    pub account_id: String,
    pub months: i64,
    pub amount_cents: i64,
    pub currency: String,
}

fn parse(ts: &str) -> Option<OffsetDateTime> {
    OffsetDateTime::parse(ts, &Rfc3339).ok()
}

/// `ts` moved by `months` calendar months (negative goes back), keeping the
/// time of day; a day the target month lacks becomes its last day (31 Jan
/// plus one month is 28 or 29 Feb).
pub(crate) fn add_months(ts: OffsetDateTime, months: i64) -> OffsetDateTime {
    let zero_based = ts.year() as i64 * 12 + (ts.month() as i64 - 1) + months;
    let year = zero_based.div_euclid(12) as i32;
    let month = Month::try_from((zero_based.rem_euclid(12) + 1) as u8).expect("1..=12");
    let last = month.length(year);
    let day = ts.day().min(last);
    let date = time::Date::from_calendar_date(year, month, day).expect("a valid date");
    ts.replace_date(date)
}

impl Plan {
    fn for_paid_through(paid_through: Option<String>, now: OffsetDateTime) -> Self {
        let paid = paid_through
            .as_deref()
            .and_then(parse)
            .is_some_and(|t| t > now);
        Self {
            paid,
            paid_through,
            storage_limit: Some(if paid {
                PAID_STORAGE_BYTES
            } else {
                FREE_STORAGE_BYTES
            }),
            bridge_limit: if paid { None } else { Some(FREE_BRIDGES) },
            direct_writes: paid,
        }
    }

    /// A server without plans: nothing is limited.
    fn unlimited() -> Self {
        Self {
            paid: false,
            paid_through: None,
            storage_limit: None,
            bridge_limit: None,
            direct_writes: true,
        }
    }
}

impl Engine {
    /// Thin every account's earlier versions by `retention`: recent ones all
    /// kept, older ones one per editing session, then one per day, then gone,
    /// with paid time (and its grace period) reaching further back than the
    /// free plan. Every note's current body is kept. Nothing happens on a
    /// server without plans.
    pub async fn prune_history(&self, retention: &HistoryRetention) -> EngineResult<u64> {
        if !self.plan_limits {
            return Ok(0);
        }
        Ok(history::prune(&self.db, retention, OffsetDateTime::now_utc()).await?)
    }

    pub async fn plan(&self, account_id: &str) -> EngineResult<Plan> {
        if !self.plan_limits {
            return Ok(Plan::unlimited());
        }
        let paid_through = billing::paid_through(&self.db, account_id).await?;
        Ok(Plan::for_paid_through(
            paid_through,
            OffsetDateTime::now_utc(),
        ))
    }

    pub async fn usage(&self, account_id: &str) -> EngineResult<Usage> {
        Ok(Usage {
            storage_bytes: billing::stored_usage(&self.db, account_id).await?,
            bridges: billing::active_bridges(&self.db, account_id).await?,
        })
    }

    /// Refuse a write that adds `incoming` bytes when the account would pass
    /// its storage limit. A write that frees space (or adds none) always goes
    /// through, so an account over its limit can still tidy up.
    pub(crate) async fn check_storage(
        &self,
        tx: &mut sqlx::Transaction<'static, sqlx::Sqlite>,
        account_id: &str,
        incoming: i64,
    ) -> EngineResult<()> {
        if incoming <= 0 || !self.plan_limits {
            return Ok(());
        }
        let paid_through = billing::paid_through(&mut **tx, account_id).await?;
        let plan = Plan::for_paid_through(paid_through, OffsetDateTime::now_utc());
        let Some(limit) = plan.storage_limit else {
            return Ok(());
        };
        let used = billing::stored_usage(&mut **tx, account_id).await?;
        if used + incoming > limit {
            return Err(EngineError::quota_exceeded(if plan.paid {
                "your storage is full: delete or empty the trash to make room"
            } else if self.payments {
                "your free storage is full: add time for more room, or delete and empty the trash"
            } else {
                "your free storage is full: delete and empty the trash to make room"
            }));
        }
        Ok(())
    }

    /// Refuse another bridge past the plan's limit.
    pub(crate) async fn check_bridges(
        &self,
        tx: &mut sqlx::Transaction<'static, sqlx::Sqlite>,
        account_id: &str,
    ) -> EngineResult<()> {
        if !self.plan_limits {
            return Ok(());
        }
        let paid_through = billing::paid_through(&mut **tx, account_id).await?;
        let plan = Plan::for_paid_through(paid_through, OffsetDateTime::now_utc());
        if let Some(limit) = plan.bridge_limit {
            if billing::active_bridges(&mut **tx, account_id).await? >= limit {
                return Err(EngineError::quota_exceeded(if self.payments {
                    "the free plan connects one bridge, which every app on one computer shares: \
                     disconnect it, or add time for more"
                } else {
                    "the free plan connects one bridge, which every app on one computer shares: \
                     disconnect it to connect another"
                }));
            }
        }
        Ok(())
    }

    /// Record a paid order and extend the account's paid time, once per order
    /// however often it is reported. Returns whether this call applied it.
    pub async fn record_paid_order(&self, order: PaidOrder) -> EngineResult<bool> {
        if !DURATIONS_MONTHS.contains(&order.months) {
            return Err(EngineError::invalid_input("unknown duration"));
        }
        let now_dt = OffsetDateTime::now_utc();
        let now = crate::iso(now_dt);
        let mut tx = self.begin().await?;
        if accounts::get_by_id(&mut *tx, &order.account_id)
            .await?
            .is_none()
        {
            // Paid for an account that no longer exists (closed in between).
            // Nothing to extend; the provider refunds by hand.
            return Err(EngineError::not_found("account not found"));
        }
        let inserted = billing::insert_payment(
            &mut *tx,
            &PaymentRow {
                payment_id: format!("pay_{}", superstow_crypto::random_secret()),
                account_id: order.account_id.clone(),
                provider: order.provider.to_string(),
                provider_order_id: order.order_id.clone(),
                months: order.months,
                amount_cents: order.amount_cents,
                currency: order.currency.clone(),
                status: "paid".into(),
                created_at: now.clone(),
                refunded_at: None,
            },
        )
        .await?;
        if !inserted {
            return Ok(false);
        }
        // Time stacks: bought while paid, it starts when the current time
        // ends; bought after it ran out, it starts now.
        let current = billing::paid_through(&mut *tx, &order.account_id)
            .await?
            .as_deref()
            .and_then(parse)
            .filter(|t| *t > now_dt)
            .unwrap_or(now_dt);
        let until = crate::iso(add_months(current, order.months));
        billing::set_paid_through(&mut *tx, &order.account_id, Some(&until)).await?;
        tx.commit().await.map_err(DbError::from)?;
        Ok(true)
    }

    /// A full refund takes the order's months back off the paid time, which
    /// may leave it ended in the past. Once per order. Returns whether this
    /// call applied it.
    ///
    /// A refund can arrive before its payment (deliveries are not ordered).
    /// Then it is recorded as a refunded order, so the payment that follows
    /// finds the order already there and adds nothing.
    pub async fn record_refund(&self, refund: RefundedOrder) -> EngineResult<bool> {
        let now_dt = OffsetDateTime::now_utc();
        let now = crate::iso(now_dt);
        let mut tx = self.begin().await?;
        let Some(payment) =
            billing::mark_refunded(&mut *tx, refund.provider, &refund.order_id, &now).await?
        else {
            if let (Some(account_id), Some(months)) = (&refund.account_id, refund.months) {
                if DURATIONS_MONTHS.contains(&months)
                    && accounts::get_by_id(&mut *tx, account_id).await?.is_some()
                {
                    billing::insert_payment(
                        &mut *tx,
                        &PaymentRow {
                            payment_id: format!("pay_{}", superstow_crypto::random_secret()),
                            account_id: account_id.clone(),
                            provider: refund.provider.to_string(),
                            provider_order_id: refund.order_id.clone(),
                            months,
                            amount_cents: 0,
                            currency: String::new(),
                            status: "refunded".into(),
                            created_at: now.clone(),
                            refunded_at: Some(now),
                        },
                    )
                    .await?;
                    tx.commit().await.map_err(DbError::from)?;
                }
            }
            return Ok(false);
        };
        if let Some(current) = billing::paid_through(&mut *tx, &payment.account_id)
            .await?
            .as_deref()
            .and_then(parse)
        {
            // Kept even when it falls in the past: the account reads as unpaid
            // from it, and the history grace period runs from it. Clearing it
            // would read as never paid, and lose the grace.
            let back = add_months(current, -payment.months);
            billing::set_paid_through(&mut *tx, &payment.account_id, Some(&crate::iso(back)))
                .await?;
        }
        tx.commit().await.map_err(DbError::from)?;
        Ok(true)
    }

    pub async fn list_payments(&self, account_id: &str) -> EngineResult<Vec<PaymentRow>> {
        Ok(billing::list_payments(&self.db, account_id).await?)
    }

    /// Close and erase the account: every note, key, session, bridge and
    /// payment record it owns, at once. Proves the passphrase first, and a
    /// wrong one counts against the calling session's failure budget.
    pub async fn delete_account(
        &self,
        account_id: &str,
        session_id: &str,
        passphrase_hash: &str,
    ) -> EngineResult<()> {
        crate::auth::validate_client_hash(passphrase_hash)?;
        // Spend the guess before comparing. A right guess needs no give-back:
        // erasing the account removes its failure rows too.
        self.reserve_auth_attempt(account_id, Some(session_id), OffsetDateTime::now_utc())
            .await?;
        let mut tx = self.begin().await?;
        let account = accounts::get_by_id(&mut *tx, account_id)
            .await?
            .ok_or_else(|| EngineError::not_found("account not found"))?;
        if !superstow_crypto::verify_passphrase_hash(
            &stored_passphrase_hash(passphrase_hash),
            &account.passphrase_hash,
        ) {
            return Err(EngineError::not_authenticated(
                crate::auth::LOGIN_FAILED_MESSAGE,
            ));
        }
        billing::delete_account(&mut tx, account_id).await?;
        tx.commit().await.map_err(DbError::from)?;
        self.sink.sessions_ended(account_id);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use superstow_db::history::Thinning;
    use time::macros::datetime;

    const USAGE_ACCOUNT: &str = "ACRN-USAGE-TEST-0001";
    const OTHER_ACCOUNT: &str = "ACRN-USAGE-TEST-0002";
    const PAIRING: &str = "pair-usage";
    const LONG_AGO: &str = "2020-01-01T00:00:00Z";
    /// After any note's `updated_at`, so accepting is never a conflict.
    const FAR_FUTURE: &str = "2999-01-01T00:00:00Z";
    /// The rule as the hosted server sets it.
    const RETENTION: HistoryRetention = HistoryRetention {
        keep_all: time::Duration::hours(24),
        session_gap: time::Duration::minutes(10),
        lapse_grace: time::Duration::days(30),
        free: Thinning {
            per_session: time::Duration::days(7),
            per_day: time::Duration::days(7),
        },
        paid: Thinning {
            per_session: time::Duration::days(30),
            per_day: time::Duration::days(90),
        },
    };

    async fn usage_fixture() -> Engine {
        let engine =
            Engine::without_sink(superstow_db::pool::test_pool().await).with_plan_limits(true);
        for account_id in [USAGE_ACCOUNT, OTHER_ACCOUNT] {
            superstow_db::accounts::insert(
                &engine.db,
                &superstow_db::accounts::AccountRow {
                    account_id: account_id.into(),
                    passphrase_hash: "h".into(),
                    kdf_params: "{}".into(),
                    status: superstow_db::AccountStatus::Active,
                    paid_through_at: None,
                    last_login_at: None,
                    created_at: LONG_AGO.into(),
                },
            )
            .await
            .unwrap();
        }
        superstow_db::pairings::insert_for_tests(&engine.db, PAIRING, USAGE_ACCOUNT, LONG_AGO)
            .await
            .unwrap();
        engine
    }

    /// The figure the write path trusts, the figure Settings shows, and a full
    /// recomputation, all equal. Returns the figure so a step can say which way
    /// it should have moved.
    async fn assert_usage_is_right(engine: &Engine, step: &str) -> i64 {
        let full = billing::storage_bytes(&engine.db, USAGE_ACCOUNT)
            .await
            .unwrap();
        let stored = billing::stored_usage(&engine.db, USAGE_ACCOUNT)
            .await
            .unwrap();
        assert_eq!(stored, full, "stored figure after: {step}");
        let shown = engine.usage(USAGE_ACCOUNT).await.unwrap().storage_bytes;
        assert_eq!(shown, full, "usage shown after: {step}");
        full
    }

    async fn create(
        engine: &Engine,
        note_id: &str,
        body: Option<usize>,
        meta: usize,
    ) -> EngineResult<superstow_db::notes::NoteRow> {
        engine
            .create_note(
                USAGE_ACCOUNT,
                crate::input::NoteCreateInput {
                    note_id: Some(note_id.into()),
                    meta: (meta > 0).then(|| "m".repeat(meta)),
                    access: None,
                    rules_version: None,
                    seal_key: None,
                    initial_snapshot: crate::input::InitialSnapshotInput {
                        snapshot_id: Some(format!("{note_id}-s0")),
                        payload: body.map(|n| "b".repeat(n)),
                        nonce: String::new(),
                        associated_data: String::new(),
                        op_count: 0,
                    },
                    initial_ops: vec![],
                },
            )
            .await
    }

    async fn save(
        engine: &Engine,
        note_id: &str,
        previous: &str,
        snapshot_id: &str,
        body: usize,
    ) -> EngineResult<superstow_db::snapshots::SnapshotRow> {
        engine
            .patch_note(
                USAGE_ACCOUNT,
                note_id,
                crate::input::NotePatchInput {
                    snapshot: crate::input::PatchSnapshotInput {
                        snapshot_id: snapshot_id.into(),
                        seal_key: None,
                        payload: "b".repeat(body),
                        nonce: String::new(),
                        associated_data: String::new(),
                        op_count: 0,
                    },
                    ops: vec![],
                    previous_snapshot_id: previous.into(),
                },
                None,
            )
            .await
    }

    async fn insert_pending_proposal(engine: &Engine, id: &str, target: &str, body: usize) {
        superstow_db::proposals::insert(
            &engine.db,
            &superstow_db::proposals::ProposalRow {
                proposal_id: id.into(),
                account_id: USAGE_ACCOUNT.into(),
                target_note_id: Some(target.into()),
                pairing_id: PAIRING.into(),
                body_ciphertext: "p".repeat(body),
                nonce: String::new(),
                associated_data: String::new(),
                status: superstow_db::ProposalStatus::Pending,
                resolution_reason_ciphertext: None,
                created_at: FAR_FUTURE.into(),
                resolved_at: None,
                auto_accepted: false,
                model: None,
                prompt_hint: None,
                session_id: None,
                base_snapshot_id: None,
            },
        )
        .await
        .unwrap();
    }

    fn note_change(note_id: &str, expected_version: i64) -> crate::sealed::NoteChangeInput {
        crate::sealed::NoteChangeInput {
            note_id: note_id.into(),
            expected_version,
            meta: None,
            access: None,
            trashed: None,
            purge: false,
            seal_key: None,
            snapshot: None,
            level_confirmed: None,
        }
    }

    async fn apply_note_change(engine: &Engine, change: crate::sealed::NoteChangeInput) {
        engine
            .apply_batch(
                USAGE_ACCOUNT,
                crate::sealed::BatchInput {
                    notes: vec![change],
                    ..Default::default()
                },
                None,
            )
            .await
            .unwrap();
    }

    async fn meta_version(engine: &Engine, note_id: &str) -> i64 {
        let (version,): (i64,) = sqlx::query_as("SELECT meta_version FROM notes WHERE note_id = ?")
            .bind(note_id)
            .fetch_one(&engine.db)
            .await
            .unwrap();
        version
    }

    /// Every path that changes stored bytes, each checked against a full
    /// recomputation, and against the direction it should have moved.
    #[tokio::test]
    async fn the_stored_usage_stays_right_through_every_write() {
        use superstow_db::{snapshots, ProposalStatus};
        let engine = usage_fixture().await;
        assert_eq!(assert_usage_is_right(&engine, "signup").await, 0);

        // Create.
        create(&engine, "n1", Some(1000), 100).await.unwrap();
        let after_create = assert_usage_is_right(&engine, "create").await;
        assert_eq!(after_create, 1100);
        create(&engine, "n2", None, 0).await.unwrap();
        assert_usage_is_right(&engine, "create an empty note").await;

        // Save: grow, then shrink. Only the head counts.
        save(&engine, "n1", "n1-s0", "n1-s1", 3000).await.unwrap();
        assert_eq!(assert_usage_is_right(&engine, "grow").await, 3100);
        save(&engine, "n1", "n1-s1", "n1-s2", 500).await.unwrap();
        assert_eq!(assert_usage_is_right(&engine, "shrink").await, 600);

        // Batch metadata: bigger, then smaller.
        let mut change = note_change("n1", meta_version(&engine, "n1").await);
        change.meta = Some("m".repeat(400));
        apply_note_change(&engine, change).await;
        assert_eq!(assert_usage_is_right(&engine, "grow metadata").await, 900);
        let mut change = note_change("n1", meta_version(&engine, "n1").await);
        change.meta = Some("m".repeat(50));
        apply_note_change(&engine, change).await;
        assert_eq!(assert_usage_is_right(&engine, "shrink metadata").await, 550);

        // Documents: created, then rewritten.
        for (bytes, version, want) in [(700, 0, 1250), (200, 1, 750)] {
            engine
                .apply_batch(
                    USAGE_ACCOUNT,
                    crate::sealed::BatchInput {
                        docs: vec![crate::sealed::DocWriteInput {
                            name: superstow_db::sealed::DocName::Folders,
                            payload: "d".repeat(bytes),
                            expected_version: version,
                        }],
                        ..Default::default()
                    },
                    None,
                )
                .await
                .unwrap();
            assert_eq!(
                assert_usage_is_right(&engine, "write a document").await,
                want
            );
        }

        // A proposal counts while it waits, sealed metadata included.
        insert_pending_proposal(&engine, "p-accept", "n1", 2000).await;
        assert_eq!(assert_usage_is_right(&engine, "propose").await, 2750);
        superstow_db::bridges::set_proposal_seal(&engine.db, "p-accept", 1, &"s".repeat(30))
            .await
            .unwrap();
        assert_eq!(
            assert_usage_is_right(&engine, "seal a proposal").await,
            2780
        );

        // Accept: the proposal stops counting and its body becomes the head.
        engine
            .accept_proposal(
                USAGE_ACCOUNT,
                "p-accept",
                crate::input::ProposalAcceptInput {
                    edited_ops: None,
                    materialized_snapshot: Some(crate::input::MaterializedSnapshotInput {
                        snapshot_id: "n1-accepted".into(),
                        seal_key: None,
                        payload: "b".repeat(900),
                    }),
                    note_id: None,
                    base_snapshot_id: None,
                },
            )
            .await
            .unwrap();
        assert_eq!(assert_usage_is_right(&engine, "accept").await, 1150);

        // Undo: the old head is back, and the proposal waits again.
        engine
            .undo_proposal(USAGE_ACCOUNT, "p-accept", Default::default())
            .await
            .unwrap();
        assert_eq!(assert_usage_is_right(&engine, "undo").await, 2780);

        // Resolved another way: rejected proposals stop counting.
        superstow_db::proposals::update_status(
            &engine.db,
            "p-accept",
            USAGE_ACCOUNT,
            ProposalStatus::Pending,
            ProposalStatus::Rejected,
            Some(LONG_AGO),
            None,
        )
        .await
        .unwrap();
        assert_eq!(assert_usage_is_right(&engine, "reject").await, 750);

        // History: an old snapshot is not the head, so neither adding nor
        // pruning it moves the figure.
        snapshots::insert(
            &engine.db,
            &snapshots::SnapshotRow {
                snapshot_id: "n1-ancient".into(),
                note_id: "n1".into(),
                payload: "b".repeat(5000),
                nonce: String::new(),
                associated_data: String::new(),
                op_count: 0,
                created_at: LONG_AGO.into(),
            },
        )
        .await
        .unwrap();
        assert_eq!(assert_usage_is_right(&engine, "add old history").await, 750);
        assert_eq!(engine.prune_history(&RETENTION).await.unwrap(), 1);
        assert_eq!(assert_usage_is_right(&engine, "history prune").await, 750);

        // Trash keeps counting until the purge.
        let mut change = note_change("n1", meta_version(&engine, "n1").await);
        change.trashed = Some(true);
        apply_note_change(&engine, change).await;
        assert_eq!(assert_usage_is_right(&engine, "trash").await, 750);
        let mut change = note_change("n1", meta_version(&engine, "n1").await);
        change.purge = true;
        apply_note_change(&engine, change).await;
        assert_eq!(assert_usage_is_right(&engine, "purge").await, 200);

        // The retention sweep is a purge too.
        create(&engine, "n3", Some(300), 20).await.unwrap();
        let mut change = note_change("n3", meta_version(&engine, "n3").await);
        change.trashed = Some(true);
        apply_note_change(&engine, change).await;
        assert_eq!(assert_usage_is_right(&engine, "trash again").await, 520);
        engine.sweep_trash(FAR_FUTURE).await.unwrap();
        assert_eq!(assert_usage_is_right(&engine, "trash sweep").await, 200);

        // No write above touched the other account's figure.
        assert_eq!(
            billing::stored_usage(&engine.db, OTHER_ACCOUNT)
                .await
                .unwrap(),
            0
        );
    }

    /// An earlier version of `n1` from `days` days ago, its own editing
    /// session: paid time keeps it up to 30 days, the free plan up to 7.
    async fn earlier_version(engine: &Engine, snapshot_id: &str, days: i64) {
        superstow_db::snapshots::insert(
            &engine.db,
            &superstow_db::snapshots::SnapshotRow {
                snapshot_id: snapshot_id.into(),
                note_id: "n1".into(),
                payload: "b".repeat(10),
                nonce: String::new(),
                associated_data: String::new(),
                op_count: 0,
                created_at: crate::iso_in(-time::Duration::days(days)),
            },
        )
        .await
        .unwrap();
    }

    async fn set_paid_through(engine: &Engine, days_ago: i64) {
        sqlx::query("UPDATE accounts SET paid_through_at = ? WHERE account_id = ?")
            .bind(crate::iso_in(-time::Duration::days(days_ago)))
            .bind(USAGE_ACCOUNT)
            .execute(&engine.db)
            .await
            .unwrap();
    }

    /// Paid time that has ended keeps the paid rule for the grace period: a
    /// day short of it a session from 20 days ago stays, a day past it the free
    /// rule removes it.
    #[tokio::test]
    async fn history_outlives_paid_time_by_the_grace_period() {
        let engine = usage_fixture().await;
        earlier_version_before_head(&engine).await;

        set_paid_through(&engine, 29).await;
        assert_eq!(engine.prune_history(&RETENTION).await.unwrap(), 0);
        set_paid_through(&engine, 31).await;
        assert_eq!(engine.prune_history(&RETENTION).await.unwrap(), 1);
    }

    /// `n1`, with a head written now and a version from 20 days ago.
    async fn earlier_version_before_head(engine: &Engine) {
        create(engine, "n1", Some(10), 0).await.unwrap();
        earlier_version(engine, "n1-earlier", 20).await;
    }

    /// Paid time that ended the grace period ago has had all of it: the free
    /// rule applies from that instant on. The sweep runs a moment after the
    /// date is set, so this cannot tell `<` from `<=`; the database test pins
    /// the instant itself.
    #[tokio::test]
    async fn the_grace_period_ends_at_exactly_its_length() {
        let engine = usage_fixture().await;
        earlier_version_before_head(&engine).await;
        set_paid_through(&engine, 30).await;
        assert_eq!(engine.prune_history(&RETENTION).await.unwrap(), 1);
    }

    /// A refund that takes the paid time back into the past leaves that past
    /// date, not "never paid": the grace period runs from it, and the history
    /// stays.
    #[tokio::test]
    async fn a_refund_into_the_past_keeps_the_grace_period() {
        let engine = usage_fixture().await;
        earlier_version_before_head(&engine).await;
        assert!(engine
            .record_paid_order(PaidOrder {
                provider: "dodo",
                order_id: "ord_grace".into(),
                account_id: USAGE_ACCOUNT.into(),
                months: 1,
                amount_cents: 500,
                currency: "USD".into(),
            })
            .await
            .unwrap());
        assert!(engine
            .record_refund(RefundedOrder {
                provider: "dodo",
                order_id: "ord_grace".into(),
                account_id: None,
                months: None,
            })
            .await
            .unwrap());

        let plan = engine.plan(USAGE_ACCOUNT).await.unwrap();
        assert!(!plan.paid);
        let until = plan.paid_through.as_deref().and_then(parse).unwrap();
        assert!(until <= OffsetDateTime::now_utc());
        assert_eq!(engine.prune_history(&RETENTION).await.unwrap(), 0);
    }

    /// A server without plans removes no history, however old.
    #[tokio::test]
    async fn a_server_without_plans_keeps_every_version() {
        let engine = usage_fixture().await.with_plan_limits(false);
        create(&engine, "n1", Some(10), 0).await.unwrap();
        earlier_version(&engine, "n1-ancient", 400).await;
        earlier_version(&engine, "n1-old", 100).await;
        assert_eq!(engine.prune_history(&RETENTION).await.unwrap(), 0);
        let (left,): (i64,) = sqlx::query_as("SELECT count(*) FROM snapshots WHERE note_id = 'n1'")
            .fetch_one(&engine.db)
            .await
            .unwrap();
        assert_eq!(left, 3);
    }

    #[tokio::test]
    async fn deleting_an_account_leaves_every_other_figure_right() {
        let engine = usage_fixture().await;
        create(&engine, "n1", Some(1000), 100).await.unwrap();
        insert_pending_proposal(&engine, "p1", "n1", 500).await;
        sqlx::query(
            "INSERT INTO vault_docs (account_id, name, payload, version, updated_at) \
             VALUES (?, 'folders', 'dddd', 1, ?)",
        )
        .bind(OTHER_ACCOUNT)
        .bind(LONG_AGO)
        .execute(&engine.db)
        .await
        .unwrap();

        let mut conn = engine.db.acquire().await.unwrap();
        assert!(billing::delete_account(&mut conn, USAGE_ACCOUNT)
            .await
            .unwrap());
        drop(conn);

        assert_eq!(
            billing::stored_usage(&engine.db, USAGE_ACCOUNT)
                .await
                .unwrap(),
            0
        );
        assert_eq!(
            billing::stored_usage(&engine.db, OTHER_ACCOUNT)
                .await
                .unwrap(),
            billing::storage_bytes(&engine.db, OTHER_ACCOUNT)
                .await
                .unwrap()
        );
    }

    /// A real fill rather than a set counter: the refusal has to come from bytes
    /// the triggers counted on the way in.
    #[tokio::test]
    async fn a_full_account_refuses_a_growing_save_and_takes_a_shrinking_one() {
        let engine = usage_fixture().await;
        let chunk = crate::sealed::MAX_SNAPSHOT_BYTES;
        let notes = FREE_STORAGE_BYTES as usize / chunk;
        for i in 0..notes {
            create(&engine, &format!("fill-{i}"), Some(chunk), 0)
                .await
                .unwrap();
        }
        let left = FREE_STORAGE_BYTES as usize - notes * chunk;
        create(&engine, "last", Some(left), 0).await.unwrap();
        assert_eq!(
            assert_usage_is_right(&engine, "fill").await,
            FREE_STORAGE_BYTES
        );

        let refused = save(&engine, "last", "last-s0", "last-grow", left + 1)
            .await
            .unwrap_err();
        assert!(
            matches!(refused, EngineError::QuotaExceeded { .. }),
            "{refused:?}"
        );
        assert_eq!(
            assert_usage_is_right(&engine, "refused save").await,
            FREE_STORAGE_BYTES,
            "a refused save stores nothing"
        );

        // Adding nothing and freeing space both still go through.
        save(&engine, "last", "last-s0", "last-same", left)
            .await
            .unwrap();
        assert_usage_is_right(&engine, "same-size save").await;
        save(&engine, "last", "last-same", "last-less", left - 10)
            .await
            .unwrap();
        assert_eq!(
            assert_usage_is_right(&engine, "shrinking save").await,
            FREE_STORAGE_BYTES - 10
        );

        // And the room it freed can be used again.
        save(&engine, "last", "last-less", "last-more", left)
            .await
            .unwrap();
        assert_eq!(
            assert_usage_is_right(&engine, "growing back").await,
            FREE_STORAGE_BYTES
        );
    }

    async fn set_stored_figure(engine: &Engine, bytes: i64) {
        sqlx::query("UPDATE accounts SET storage_bytes = ? WHERE account_id = ?")
            .bind(bytes)
            .bind(USAGE_ACCOUNT)
            .execute(&engine.db)
            .await
            .unwrap();
    }

    /// The point of the stored figure is that nothing counts every note's body. Set
    /// far from what a count finds, so a count cannot pass for reading it. The
    /// refusal offers to add time only where the server takes payments: with
    /// plans on and no payments, an agent told to add time could not.
    #[tokio::test]
    async fn the_write_check_and_settings_use_the_stored_figure_not_a_count() {
        for payments in [true, false] {
            let engine = usage_fixture().await.with_payments(payments);
            create(&engine, "n", Some(10), 0).await.unwrap();
            set_stored_figure(&engine, FREE_STORAGE_BYTES).await;

            assert_eq!(
                engine.usage(USAGE_ACCOUNT).await.unwrap().storage_bytes,
                FREE_STORAGE_BYTES
            );
            let refused = save(&engine, "n", "n-s0", "n-grow", 11).await.unwrap_err();
            let EngineError::QuotaExceeded(message) = &refused else {
                panic!("payments {payments}: {refused:?}");
            };
            assert_eq!(
                message.contains("add time"),
                payments,
                "payments {payments}: {message}"
            );
        }
    }

    #[tokio::test]
    async fn an_account_over_its_limit_can_still_add_nothing_or_free_space() {
        let engine = usage_fixture().await;
        create(&engine, "n", Some(100), 0).await.unwrap();
        set_stored_figure(&engine, FREE_STORAGE_BYTES + 5000).await;

        let refused = save(&engine, "n", "n-s0", "n-grow", 101).await.unwrap_err();
        assert!(
            matches!(refused, EngineError::QuotaExceeded { .. }),
            "{refused:?}"
        );
        save(&engine, "n", "n-s0", "n-same", 100).await.unwrap();
        save(&engine, "n", "n-same", "n-less", 90).await.unwrap();

        let mut change = note_change("n", meta_version(&engine, "n").await);
        change.trashed = Some(true);
        apply_note_change(&engine, change).await;
        let mut change = note_change("n", meta_version(&engine, "n").await);
        change.purge = true;
        apply_note_change(&engine, change).await;
    }

    async fn accept(
        engine: &Engine,
        proposal_id: &str,
        snapshot_id: &str,
        body: usize,
    ) -> EngineResult<superstow_db::proposals::ProposalRow> {
        engine
            .accept_proposal(
                USAGE_ACCOUNT,
                proposal_id,
                crate::input::ProposalAcceptInput {
                    edited_ops: None,
                    materialized_snapshot: Some(crate::input::MaterializedSnapshotInput {
                        snapshot_id: snapshot_id.into(),
                        seal_key: None,
                        payload: "b".repeat(body),
                    }),
                    note_id: None,
                    base_snapshot_id: None,
                },
            )
            .await
    }

    async fn head_of(engine: &Engine, note_id: &str) -> String {
        superstow_db::snapshots::get_latest_for_note(&engine.db, note_id, USAGE_ACCOUNT)
            .await
            .unwrap()
            .unwrap()
            .snapshot_id
    }

    /// Accepting an agent's edit writes a note body like a save does, so a full
    /// account refuses it the same way, but only for what it adds on net: the
    /// waiting proposal (body and sealed metadata) counts against storage and
    /// stops counting once accepted, so those bytes are credited.
    #[tokio::test]
    async fn a_full_account_refuses_an_accept_only_for_its_net_growth() {
        let engine = usage_fixture().await;
        create(&engine, "n", Some(100), 0).await.unwrap();
        // 1 byte of body and no metadata: frees 1 byte when accepted.
        insert_pending_proposal(&engine, "small", "n", 1).await;
        // 50 bytes of body and 10 of metadata: frees 60 bytes when accepted.
        insert_pending_proposal(&engine, "big", "n", 50).await;
        superstow_db::bridges::set_proposal_seal(&engine.db, "big", 1, &"m".repeat(10))
            .await
            .unwrap();
        set_stored_figure(&engine, FREE_STORAGE_BYTES).await;

        // Growing the note by 2 bytes while freeing 1 adds 1 on net: refused,
        // with the error a save gets.
        let save_refused = save(&engine, "n", "n-s0", "n-grow", 101).await.unwrap_err();
        let accept_refused = accept(&engine, "small", "n-accept-grow", 102)
            .await
            .unwrap_err();
        assert!(
            matches!(accept_refused, EngineError::QuotaExceeded { .. }),
            "{accept_refused:?}"
        );
        assert_eq!(format!("{accept_refused:?}"), format!("{save_refused:?}"));

        // A refused accept writes nothing: the proposal still waits and the
        // head is the one it had.
        let proposal = superstow_db::proposals::get_by_id(&engine.db, "small", USAGE_ACCOUNT)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(proposal.status, superstow_db::ProposalStatus::Pending);
        assert_eq!(head_of(&engine, "n").await, "n-s0");

        // Growing the note by 59 bytes while freeing 60 lowers usage: it lands
        // on the full account.
        accept(&engine, "big", "n-accept-big", 159).await.unwrap();
        assert_eq!(head_of(&engine, "n").await, "n-accept-big");

        // Growing by exactly what the accept frees adds nothing: it lands too.
        accept(&engine, "small", "n-accept-small", 160)
            .await
            .unwrap();
        assert_eq!(head_of(&engine, "n").await, "n-accept-small");
    }

    /// A re-seal is not charged: a full account must still be able to share,
    /// un-share and rotate. So it may carry the head's text and nothing more. Its
    /// size may differ from the head's only by the difference in snapshot id
    /// length, which the snapshot's associated data carries; the id is bounded,
    /// so repeated re-seals cannot grow a head either.
    #[tokio::test]
    async fn a_re_seal_carries_the_heads_text_and_nothing_more() {
        let engine = usage_fixture().await;
        create(&engine, "n", Some(100), 10).await.unwrap();
        let before = assert_usage_is_right(&engine, "create").await;
        let reseal = |id: &str, payload: String, previous: &str| {
            let mut change = note_change("n", 0);
            change.meta = Some("m".repeat(10));
            change.seal_key = Some(0);
            change.snapshot = Some(crate::sealed::BatchSnapshotInput {
                snapshot_id: id.into(),
                payload,
                previous_snapshot_id: previous.into(),
                edited: false,
            });
            change
        };
        let batch = |change| crate::sealed::BatchInput {
            notes: vec![change],
            ..Default::default()
        };

        let mut grown = reseal("n-s1", "b".repeat(5000), "n-s0");
        grown.expected_version = meta_version(&engine, "n").await;
        let refused = engine
            .apply_batch(USAGE_ACCOUNT, batch(grown), None)
            .await
            .unwrap_err();
        assert!(
            matches!(refused, EngineError::InvalidInput { .. }),
            "{refused:?}"
        );
        assert_eq!(assert_usage_is_right(&engine, "refused").await, before);

        // A longer id makes room for exactly itself: 11 more bytes. The test's
        // bodies are counted as base64 is decoded, 3 bytes for 4 characters.
        let mut longer = reseal("n-s1-0123456789", "b".repeat(115), "n-s0");
        longer.expected_version = meta_version(&engine, "n").await;
        engine
            .apply_batch(USAGE_ACCOUNT, batch(longer), None)
            .await
            .unwrap();
        // Back to a short id: the room goes with it.
        let mut back = reseal("n-s2", "b".repeat(115), "n-s1-0123456789");
        back.expected_version = meta_version(&engine, "n").await;
        let refused = engine
            .apply_batch(USAGE_ACCOUNT, batch(back), None)
            .await
            .unwrap_err();
        assert!(
            matches!(refused, EngineError::InvalidInput { .. }),
            "{refused:?}"
        );
        let mut back = reseal("n-s2", "b".repeat(100), "n-s1-0123456789");
        back.expected_version = meta_version(&engine, "n").await;
        engine
            .apply_batch(USAGE_ACCOUNT, batch(back), None)
            .await
            .unwrap();
        assert_eq!(assert_usage_is_right(&engine, "re-sealed").await, before);

        // A new text in a batch is charged for what it adds, as a save is.
        for (stored, lands) in [(FREE_STORAGE_BYTES, false), (0, true)] {
            set_stored_figure(&engine, stored).await;
            let mut edited = note_change("n", meta_version(&engine, "n").await);
            edited.snapshot = Some(crate::sealed::BatchSnapshotInput {
                snapshot_id: "n-edited".into(),
                payload: "b".repeat(140),
                previous_snapshot_id: "n-s2".into(),
                edited: true,
            });
            match engine.apply_batch(USAGE_ACCOUNT, batch(edited), None).await {
                Ok(_) => assert!(lands),
                Err(e) => assert!(!lands && matches!(e, EngineError::QuotaExceeded { .. })),
            }
        }
        assert_eq!(head_of(&engine, "n").await, "n-edited");
    }

    /// Outsiders keeping the account locked must not stop the signed-in owner
    /// deleting it: the session's guesses have their own budget.
    #[tokio::test]
    async fn a_signed_in_owner_can_delete_the_account_while_it_is_locked() {
        let engine = Engine::without_sink(superstow_db::pool::test_pool().await);
        let hash = "1".repeat(64);
        let (account, session, _) = engine
            .signup(
                crate::input::SignupInput {
                    passphrase_hash: hash.clone(),
                    kdf_params: crate::input::KdfParams {
                        algorithm: "argon2id".into(),
                        v: 19,
                        t: 2,
                        m: 19_456,
                        p: 1,
                        salt: "AAAAAAAAAAAAAAAAAAAAAA==".into(),
                    },
                },
                None,
            )
            .await
            .unwrap();
        let wrong = crate::input::LoginInput {
            account_id: account.account_id.clone(),
            passphrase_hash: "9".repeat(64),
            remember: true,
        };
        for _ in 0..6 {
            let _ = engine.login(wrong.clone(), None, None, None).await;
        }

        engine
            .delete_account(&account.account_id, &session.session_id, &hash)
            .await
            .expect("the owner's session deletes the account");
        assert!(engine
            .get_account(&account.account_id)
            .await
            .unwrap()
            .is_none());
    }

    #[test]
    fn months_add_by_the_calendar_and_clamp_the_day() {
        assert_eq!(
            add_months(datetime!(2026-01-31 10:00 UTC), 1),
            datetime!(2026-02-28 10:00 UTC)
        );
        assert_eq!(
            add_months(datetime!(2028-01-31 10:00 UTC), 1),
            datetime!(2028-02-29 10:00 UTC)
        );
        assert_eq!(
            add_months(datetime!(2026-11-15 00:00 UTC), 3),
            datetime!(2027-02-15 00:00 UTC)
        );
        assert_eq!(
            add_months(datetime!(2026-03-31 00:00 UTC), -1),
            datetime!(2026-02-28 00:00 UTC)
        );
        assert_eq!(
            add_months(datetime!(2026-01-10 00:00 UTC), 12),
            datetime!(2027-01-10 00:00 UTC)
        );
    }

    /// The web app's pricing tables are tested against the same file, so the
    /// limits a person is shown are the limits the server enforces.
    #[test]
    fn the_limits_match_the_shared_plans_fixture() {
        let raw = std::fs::read_to_string(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../fixtures/plans.json"
        ))
        .unwrap();
        let plans: serde_json::Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(plans["free"]["storage_bytes"], FREE_STORAGE_BYTES);
        assert_eq!(plans["free"]["bridges"], FREE_BRIDGES);
        assert_eq!(plans["paid"]["storage_bytes"], PAID_STORAGE_BYTES);
        assert!(plans["paid"]["bridges"].is_null());
        let months: Vec<i64> = plans["durations"]
            .as_array()
            .unwrap()
            .iter()
            .map(|d| d["months"].as_i64().unwrap())
            .collect();
        assert_eq!(months, DURATIONS_MONTHS);
    }

    #[test]
    fn a_plan_is_paid_only_while_its_time_is_in_the_future() {
        let now = datetime!(2026-10-10 00:00 UTC);
        let free = Plan::for_paid_through(None, now);
        assert!(!free.paid);
        assert_eq!(free.bridge_limit, Some(FREE_BRIDGES));
        assert!(!free.direct_writes);
        let lapsed = Plan::for_paid_through(Some("2026-10-01T00:00:00Z".into()), now);
        assert!(!lapsed.paid);
        assert!(!lapsed.direct_writes);
        let paid = Plan::for_paid_through(Some("2026-11-01T00:00:00Z".into()), now);
        assert!(paid.paid);
        assert_eq!(paid.storage_limit, Some(PAID_STORAGE_BYTES));
        assert_eq!(paid.bridge_limit, None);
        assert!(paid.direct_writes);
    }

    #[test]
    fn a_server_without_plans_keeps_direct_writes_without_being_paid() {
        let plan = Plan::unlimited();
        assert!(!plan.paid);
        assert!(plan.direct_writes);
    }
}
