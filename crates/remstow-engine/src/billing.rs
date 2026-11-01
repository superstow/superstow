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

use remstow_core::stored_passphrase_hash;
use remstow_db::{
    accounts,
    billing::{self, PaymentRow},
    DbError,
};
use time::{format_description::well_known::Rfc3339, Month, OffsetDateTime};

use crate::error::{EngineError, EngineResult};
use crate::Engine;

const MB: i64 = 1024 * 1024;
pub const FREE_STORAGE_BYTES: i64 = 100 * MB;
pub const PAID_STORAGE_BYTES: i64 = 5 * 1024 * MB;
pub const FREE_BRIDGES: i64 = 1;
/// The durations time is sold in.
pub const DURATIONS_MONTHS: [i64; 4] = [1, 3, 6, 12];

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

fn format(ts: OffsetDateTime) -> String {
    ts.format(&Rfc3339)
        .expect("Rfc3339 formatting is infallible")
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
    /// Drop free accounts' history older than `days` days, keeping every
    /// note's current body. Paid accounts keep all of it. Nothing happens on a
    /// server without plans.
    pub async fn prune_free_history(&self, days: i64) -> EngineResult<u64> {
        if !self.plan_limits {
            return Ok(0);
        }
        let now = OffsetDateTime::now_utc();
        let before = format(now - time::Duration::days(days));
        Ok(billing::prune_free_history(&self.db, &before, &format(now)).await?)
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
            storage_bytes: billing::storage_bytes(&self.db, account_id).await?,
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
        let used = billing::storage_bytes(&mut **tx, account_id).await?;
        if used + incoming > limit {
            return Err(EngineError::quota_exceeded(if plan.paid {
                "your storage is full: delete or empty the trash to make room"
            } else {
                "your free storage is full: add time for more room, or delete and empty the trash"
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
                return Err(EngineError::quota_exceeded(
                    "the free plan connects one bridge: disconnect it, or add time for more",
                ));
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
        let now = format(now_dt);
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
                payment_id: format!("pay_{}", remstow_core::random_secret()),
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
        let until = format(add_months(current, order.months));
        billing::set_paid_through(&mut *tx, &order.account_id, Some(&until)).await?;
        tx.commit().await.map_err(DbError::from)?;
        Ok(true)
    }

    /// A full refund takes the order's months back off the paid time (never
    /// before now). Once per order. Returns whether this call applied it.
    ///
    /// A refund can arrive before its payment (deliveries are not ordered).
    /// Then it is recorded as a refunded order, so the payment that follows
    /// finds the order already there and adds nothing.
    pub async fn record_refund(&self, refund: RefundedOrder) -> EngineResult<bool> {
        let now_dt = OffsetDateTime::now_utc();
        let now = format(now_dt);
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
                            payment_id: format!("pay_{}", remstow_core::random_secret()),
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
            let back = add_months(current, -payment.months);
            let until = if back > now_dt {
                Some(format(back))
            } else {
                None
            };
            billing::set_paid_through(&mut *tx, &payment.account_id, until.as_deref()).await?;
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
        if !remstow_core::verify_passphrase_hash(
            &stored_passphrase_hash(passphrase_hash),
            &account.passphrase_hash,
        ) {
            return Err(EngineError::not_authenticated(
                crate::auth::LOGIN_FAILED_MESSAGE,
            ));
        }
        billing::delete_account(&mut tx, account_id).await?;
        tx.commit().await.map_err(DbError::from)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use time::macros::datetime;

    /// Outsiders keeping the account locked must not stop the signed-in owner
    /// deleting it: the session's guesses have their own budget.
    #[tokio::test]
    async fn a_signed_in_owner_can_delete_the_account_while_it_is_locked() {
        let engine = Engine::without_sink(remstow_db::pool::test_pool().await);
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
            let _ = engine.login(wrong.clone(), None, None).await;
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
