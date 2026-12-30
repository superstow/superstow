//! Web Push subscriptions, one per signed-in session (see migration 045).
//!
//! A row holds where the device's push service takes notifications for it
//! (`endpoint`), the keys they are encrypted to, and the person's two
//! switches. Nothing in it comes from a note.

use serde::{Deserialize, Serialize};
use sqlx::FromRow;

use crate::error::DbError;
use crate::pool::DbPool;

#[derive(Debug, Clone, PartialEq, Eq, FromRow, Serialize, Deserialize)]
pub struct PushSubscriptionRow {
    pub session_id: String,
    pub account_id: String,
    pub endpoint: String,
    /// The browser's P-256 public key, base64url.
    pub p256dh: String,
    /// The browser's 16 byte auth secret, base64url.
    pub auth: String,
    /// Send when an agent's proposal waits for review.
    pub notify_waiting: bool,
    /// Send when an agent's write lands without review.
    pub notify_landed: bool,
    pub created_at: String,
    pub last_sent_at: Option<String>,
    /// Failed sends in a row.
    pub failures: i64,
}

impl PushSubscriptionRow {
    /// Whether the device is told of a newer bridge. That has no switch of its
    /// own: it goes wherever either of the two is on.
    pub fn wants_bridge_updates(&self) -> bool {
        self.notify_waiting || self.notify_landed
    }
}

/// A subscription being saved. A switch left `None` keeps what the device had.
#[derive(Debug, Clone)]
pub struct NewSubscription<'a> {
    pub session_id: &'a str,
    pub account_id: &'a str,
    pub endpoint: &'a str,
    pub p256dh: &'a str,
    pub auth: &'a str,
    pub waiting: Option<bool>,
    pub landed: Option<bool>,
    pub created_at: &'a str,
}

/// Save `new` as its session's subscription, replacing the one the session
/// had. The endpoint is one browser's, so any other session holding it (the
/// same browser signed in to another account, or signed in again) gives it
/// up: one device never gets two accounts' notifications. The send history
/// (`last_sent_at`, `failures`) starts afresh when the endpoint changes.
///
/// A switch left out keeps the device's choice: from the row that held this
/// endpoint, if it was the same account's (an unlock signs the device in
/// afresh), or else from this session's own row. With neither it is on.
///
/// Refused, returning `false`, when the account already has `max_others`
/// other devices: counted in the same transaction as the write, so two saves
/// at once cannot both pass.
pub async fn save(
    pool: &DbPool,
    new: &NewSubscription<'_>,
    max_others: i64,
) -> Result<bool, DbError> {
    let mut tx = crate::begin(pool).await?;
    let others: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM push_subscriptions \
         WHERE account_id = ? AND session_id != ? AND endpoint != ?",
    )
    .bind(new.account_id)
    .bind(new.session_id)
    .bind(new.endpoint)
    .fetch_one(&mut *tx)
    .await?;
    if others >= max_others {
        return Ok(false);
    }
    let held: Option<(bool, bool)> = sqlx::query_as(
        "SELECT notify_waiting, notify_landed FROM push_subscriptions \
         WHERE account_id = ? AND (endpoint = ? OR session_id = ?) \
         ORDER BY endpoint = ? DESC LIMIT 1",
    )
    .bind(new.account_id)
    .bind(new.endpoint)
    .bind(new.session_id)
    .bind(new.endpoint)
    .fetch_optional(&mut *tx)
    .await?;
    let waiting = new.waiting.or(held.map(|h| h.0)).unwrap_or(true);
    let landed = new.landed.or(held.map(|h| h.1)).unwrap_or(true);
    sqlx::query("DELETE FROM push_subscriptions WHERE endpoint = ? AND session_id != ?")
        .bind(new.endpoint)
        .bind(new.session_id)
        .execute(&mut *tx)
        .await?;
    sqlx::query(
        "INSERT INTO push_subscriptions \
         (session_id, account_id, endpoint, p256dh, auth, notify_waiting, notify_landed, \
          created_at, last_sent_at, failures) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 0) \
         ON CONFLICT(session_id) DO UPDATE SET \
           account_id = excluded.account_id, \
           p256dh = excluded.p256dh, \
           auth = excluded.auth, \
           notify_waiting = excluded.notify_waiting, \
           notify_landed = excluded.notify_landed, \
           last_sent_at = CASE WHEN endpoint = excluded.endpoint THEN last_sent_at END, \
           failures = CASE WHEN endpoint = excluded.endpoint THEN failures ELSE 0 END, \
           endpoint = excluded.endpoint",
    )
    .bind(new.session_id)
    .bind(new.account_id)
    .bind(new.endpoint)
    .bind(new.p256dh)
    .bind(new.auth)
    .bind(waiting)
    .bind(landed)
    .bind(new.created_at)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(true)
}

/// The subscription a session holds, if any.
pub async fn get_for_session(
    pool: &DbPool,
    session_id: &str,
) -> Result<Option<PushSubscriptionRow>, DbError> {
    Ok(sqlx::query_as::<_, PushSubscriptionRow>(
        "SELECT * FROM push_subscriptions WHERE session_id = ?",
    )
    .bind(session_id)
    .fetch_optional(pool)
    .await?)
}

/// The subscriptions of an account whose sessions are live: the devices a
/// notification goes to. A session past its expiry is not sent to, though the
/// sweep has not removed it yet. Expiry is compared as a time, as
/// `sessions::get_live` does.
pub async fn list_for_account(
    pool: &DbPool,
    account_id: &str,
) -> Result<Vec<PushSubscriptionRow>, DbError> {
    Ok(sqlx::query_as::<_, PushSubscriptionRow>(
        "SELECT p.* FROM push_subscriptions p JOIN sessions s ON s.session_id = p.session_id \
         WHERE p.account_id = ? \
           AND (s.expires_at IS NULL OR julianday(s.expires_at) > julianday('now')) \
         ORDER BY p.created_at",
    )
    .bind(account_id)
    .fetch_all(pool)
    .await?)
}

/// Remove a session's subscription. Returns whether there was one.
pub async fn delete_for_session(pool: &DbPool, session_id: &str) -> Result<bool, DbError> {
    let result = sqlx::query("DELETE FROM push_subscriptions WHERE session_id = ?")
        .bind(session_id)
        .execute(pool)
        .await?;
    Ok(result.rows_affected() > 0)
}

/// Remove a subscription the push service says is gone. Matched on the
/// endpoint too, so a send that raced a re-subscribe does not remove the new
/// one.
pub async fn delete_gone(pool: &DbPool, session_id: &str, endpoint: &str) -> Result<(), DbError> {
    sqlx::query("DELETE FROM push_subscriptions WHERE session_id = ? AND endpoint = ?")
        .bind(session_id)
        .bind(endpoint)
        .execute(pool)
        .await?;
    Ok(())
}

/// A send to this subscription went through: its failures start again.
pub async fn record_sent(
    pool: &DbPool,
    session_id: &str,
    endpoint: &str,
    now: &str,
) -> Result<(), DbError> {
    sqlx::query(
        "UPDATE push_subscriptions SET failures = 0, last_sent_at = ? \
         WHERE session_id = ? AND endpoint = ?",
    )
    .bind(now)
    .bind(session_id)
    .bind(endpoint)
    .execute(pool)
    .await?;
    Ok(())
}

/// A send to this subscription failed. Once `max_failures` have failed in a
/// row the subscription is removed. Returns whether it was.
pub async fn record_failure(
    pool: &DbPool,
    session_id: &str,
    endpoint: &str,
    max_failures: i64,
) -> Result<bool, DbError> {
    let mut tx = crate::begin(pool).await?;
    sqlx::query(
        "UPDATE push_subscriptions SET failures = failures + 1 \
         WHERE session_id = ? AND endpoint = ?",
    )
    .bind(session_id)
    .bind(endpoint)
    .execute(&mut *tx)
    .await?;
    let removed = sqlx::query(
        "DELETE FROM push_subscriptions WHERE session_id = ? AND endpoint = ? AND failures >= ?",
    )
    .bind(session_id)
    .bind(endpoint)
    .bind(max_failures)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(removed.rows_affected() > 0)
}

/// Whether the account's one notification about bridge `version` is still to be
/// used. Every call from an older bridge asks, so it only reads: an update
/// takes the database's write lock even when it changes nothing.
pub async fn bridge_update_untold(
    pool: &DbPool,
    account_id: &str,
    version: &str,
) -> Result<bool, DbError> {
    let untold: Option<i64> = sqlx::query_scalar(
        "SELECT 1 FROM accounts WHERE account_id = ? AND bridge_update_told IS NOT ?",
    )
    .bind(account_id)
    .bind(version)
    .fetch_optional(pool)
    .await?;
    Ok(untold.is_some())
}

/// Use up that notification: true for the one call that does, which is to
/// send it.
pub async fn claim_bridge_update(
    pool: &DbPool,
    account_id: &str,
    version: &str,
) -> Result<bool, DbError> {
    let claimed = sqlx::query(
        "UPDATE accounts SET bridge_update_told = ? \
         WHERE account_id = ? AND bridge_update_told IS NOT ?",
    )
    .bind(version)
    .bind(account_id)
    .bind(version)
    .execute(pool)
    .await?;
    Ok(claimed.rows_affected() == 1)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::accounts::{self, tests::sample as account_sample};
    use crate::pool::test_pool;
    use crate::sessions::{self, SessionRow};

    const ACCOUNT: &str = "ACRN-PUSH-A";

    async fn subscribed_session(pool: &DbPool, session_id: &str) {
        sessions::insert(
            pool,
            &SessionRow {
                session_id: session_id.into(),
                account_id: ACCOUNT.into(),
                created_at: "2026-12-01T00:00:00Z".into(),
                last_seen_at: "2026-12-01T00:00:00Z".into(),
                user_agent: None,
                expires_at: Some("2000-01-01T00:00:00Z".into()),
            },
        )
        .await
        .unwrap();
        let endpoint = format!("https://fcm.googleapis.com/fcm/send/{session_id}");
        save(
            pool,
            &NewSubscription {
                session_id,
                account_id: ACCOUNT,
                endpoint: &endpoint,
                p256dh: "key",
                auth: "auth",
                waiting: None,
                landed: None,
                created_at: "2026-12-01T00:00:00Z",
            },
            20,
        )
        .await
        .unwrap();
    }

    /// Every way a device stops being signed in takes its subscription with it.
    #[tokio::test]
    async fn a_subscription_goes_with_its_session_and_its_account() {
        for ending in [
            "sign-out",
            "signing other devices out",
            "the session expiring",
            "deleting the account",
        ] {
            let pool = test_pool().await;
            accounts::insert(&pool, &account_sample(ACCOUNT))
                .await
                .unwrap();
            subscribed_session(&pool, "sess_push").await;
            match ending {
                "sign-out" => {
                    sessions::delete(&pool, "sess_push", ACCOUNT).await.unwrap();
                }
                "signing other devices out" => {
                    sessions::delete_all_except(&pool, ACCOUNT, "sess_other")
                        .await
                        .unwrap();
                }
                "the session expiring" => {
                    sessions::delete_expired(&pool).await.unwrap();
                }
                _ => {
                    sqlx::query("DELETE FROM accounts WHERE account_id = ?")
                        .bind(ACCOUNT)
                        .execute(&pool)
                        .await
                        .unwrap();
                }
            }
            assert_eq!(
                get_for_session(&pool, "sess_push").await.unwrap(),
                None,
                "{ending} left the subscription behind"
            );
        }
    }
}
