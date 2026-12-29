//! Session storage. `session_id` is the SHA-256 of the bearer token
//! (`superstow-crypto::session_id_for`), never the token itself, so a copy of this
//! table holds no working session. Resolving a bearer is hash-then-get-by-PK.

use serde::{Deserialize, Serialize};
use sqlx::FromRow;

use crate::error::DbError;
use crate::pool::DbPool;

#[derive(Debug, Clone, FromRow, Serialize, Deserialize)]
pub struct SessionRow {
    pub session_id: String,
    pub account_id: String,
    pub created_at: String,
    pub last_seen_at: String,
    pub user_agent: Option<String>,
    pub expires_at: Option<String>,
}

pub async fn insert(
    executor: impl sqlx::Executor<'_, Database = sqlx::Sqlite>,
    row: &SessionRow,
) -> Result<(), DbError> {
    sqlx::query(
        "INSERT INTO sessions \
         (session_id, account_id, created_at, last_seen_at, user_agent, expires_at) \
         VALUES (?, ?, ?, ?, ?, ?)",
    )
    .bind(&row.session_id)
    .bind(&row.account_id)
    .bind(&row.created_at)
    .bind(&row.last_seen_at)
    .bind(&row.user_agent)
    .bind(&row.expires_at)
    .execute(executor)
    .await?;
    Ok(())
}

/// A live session by its id (the hash of its bearer). No account_id gate here:
/// the caller is validating a credential, so doesn't know the account_id yet.
/// The session row is what tells them.
///
/// `expires_at` is RFC 3339 text (`...T..Z`) and `datetime('now')` is not
/// (`... ..`), so the expiry is compared as a time via `julianday`, never as
/// text. Unparseable expiry gives NULL, which reads as expired.
pub async fn get_live(pool: &DbPool, session_id: &str) -> Result<Option<SessionRow>, DbError> {
    let row = sqlx::query_as::<_, SessionRow>(
        "SELECT * FROM sessions \
         WHERE session_id = ? \
           AND (expires_at IS NULL OR julianday(expires_at) > julianday('now'))",
    )
    .bind(session_id)
    .fetch_optional(pool)
    .await?;
    Ok(row)
}

pub async fn list_for_account(pool: &DbPool, account_id: &str) -> Result<Vec<SessionRow>, DbError> {
    let rows = sqlx::query_as::<_, SessionRow>(
        "SELECT * FROM sessions \
         WHERE account_id = ? \
           AND (expires_at IS NULL OR julianday(expires_at) > julianday('now')) \
         ORDER BY created_at DESC",
    )
    .bind(account_id)
    .fetch_all(pool)
    .await?;
    Ok(rows)
}

/// Delete a session belonging to `account_id`. Returns `true` only when
/// the row matched both `session_id` and the calling account — so a user
/// cannot revoke another user's session even if they guess the id.
pub async fn delete(pool: &DbPool, session_id: &str, account_id: &str) -> Result<bool, DbError> {
    let result = sqlx::query("DELETE FROM sessions WHERE session_id = ? AND account_id = ?")
        .bind(session_id)
        .bind(account_id)
        .execute(pool)
        .await?;
    Ok(result.rows_affected() > 0)
}

/// Delete every session of `account_id` except `keep_session_id`. Returns how
/// many went. Used when a passphrase changes: every other device must sign in
/// again with the new one.
pub async fn delete_all_except(
    executor: impl sqlx::Executor<'_, Database = sqlx::Sqlite>,
    account_id: &str,
    keep_session_id: &str,
) -> Result<u64, DbError> {
    let result = sqlx::query("DELETE FROM sessions WHERE account_id = ? AND session_id != ?")
        .bind(account_id)
        .bind(keep_session_id)
        .execute(executor)
        .await?;
    Ok(result.rows_affected())
}

/// Delete every session past its expiry, across all accounts. Returns how
/// many went. Compares as times, like `get_live`.
pub async fn delete_expired(pool: &DbPool) -> Result<u64, DbError> {
    let result = sqlx::query(
        "DELETE FROM sessions \
         WHERE expires_at IS NOT NULL AND julianday(expires_at) <= julianday('now')",
    )
    .execute(pool)
    .await?;
    Ok(result.rows_affected())
}

pub async fn touch_last_seen(
    pool: &DbPool,
    session_id: &str,
    account_id: &str,
    when: &str,
) -> Result<(), DbError> {
    sqlx::query("UPDATE sessions SET last_seen_at = ? WHERE session_id = ? AND account_id = ?")
        .bind(when)
        .bind(session_id)
        .bind(account_id)
        .execute(pool)
        .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::accounts::{self, tests::sample as account_sample};
    use crate::pool::test_pool;

    fn session_sample(session_id: &str, account_id: &str) -> SessionRow {
        SessionRow {
            session_id: session_id.into(),
            account_id: account_id.into(),
            created_at: "2026-05-23T00:00:00Z".into(),
            last_seen_at: "2026-05-23T00:00:00Z".into(),
            user_agent: Some("test-agent/1.0".into()),
            expires_at: None,
        }
    }

    async fn pool_with_accounts() -> DbPool {
        let pool = test_pool().await;
        accounts::insert(&pool, &account_sample("ACRN-SESS-A"))
            .await
            .unwrap();
        accounts::insert(&pool, &account_sample("ACRN-SESS-B"))
            .await
            .unwrap();
        pool
    }

    #[tokio::test]
    async fn insert_and_get_live() {
        let pool = pool_with_accounts().await;
        let row = session_sample("sess_aaaa", "ACRN-SESS-A");
        insert(&pool, &row).await.unwrap();
        let got = get_live(&pool, "sess_aaaa").await.unwrap().unwrap();
        assert_eq!(got.session_id, "sess_aaaa");
        assert_eq!(got.account_id, "ACRN-SESS-A");
    }

    #[tokio::test]
    async fn list_for_account_returns_inserted() {
        let pool = pool_with_accounts().await;
        insert(&pool, &session_sample("sess_a1", "ACRN-SESS-A"))
            .await
            .unwrap();
        insert(&pool, &session_sample("sess_a2", "ACRN-SESS-A"))
            .await
            .unwrap();
        let list = list_for_account(&pool, "ACRN-SESS-A").await.unwrap();
        assert_eq!(list.len(), 2);
    }

    #[tokio::test]
    async fn delete_requires_owning_account() {
        let pool = pool_with_accounts().await;
        insert(&pool, &session_sample("sess_x", "ACRN-SESS-A"))
            .await
            .unwrap();

        // Different account can't delete it.
        assert!(!delete(&pool, "sess_x", "ACRN-SESS-B").await.unwrap());
        assert!(get_live(&pool, "sess_x").await.unwrap().is_some());

        // Owner can.
        assert!(delete(&pool, "sess_x", "ACRN-SESS-A").await.unwrap());
        assert!(get_live(&pool, "sess_x").await.unwrap().is_none());
    }

    #[tokio::test]
    async fn expired_session_not_returned_by_get_live() {
        let pool = pool_with_accounts().await;
        let mut row = session_sample("sess_exp", "ACRN-SESS-A");
        row.expires_at = Some("2000-01-01T00:00:00Z".into()); // expired
        insert(&pool, &row).await.unwrap();
        assert!(get_live(&pool, "sess_exp").await.unwrap().is_none());
    }

    #[tokio::test]
    async fn session_expired_earlier_today_is_not_live() {
        use time::format_description::well_known::Rfc3339;
        use time::{Duration, OffsetDateTime};

        let pool = pool_with_accounts().await;
        let now = OffsetDateTime::now_utc();
        // Stay on today's UTC date: a date change hides the text-compare bug.
        let back = if now.time().hour() == 0 && now.time().minute() == 0 {
            Duration::seconds(1)
        } else {
            Duration::minutes(1)
        };

        let mut expired = session_sample("sess_today", "ACRN-SESS-A");
        expired.expires_at = Some((now - back).format(&Rfc3339).unwrap());
        insert(&pool, &expired).await.unwrap();

        let mut live = session_sample("sess_soon", "ACRN-SESS-A");
        live.expires_at = Some((now + Duration::minutes(1)).format(&Rfc3339).unwrap());
        insert(&pool, &live).await.unwrap();

        assert!(get_live(&pool, "sess_today").await.unwrap().is_none());
        assert!(get_live(&pool, "sess_soon").await.unwrap().is_some());
        let ids: Vec<String> = list_for_account(&pool, "ACRN-SESS-A")
            .await
            .unwrap()
            .into_iter()
            .map(|s| s.session_id)
            .collect();
        assert_eq!(ids, vec!["sess_soon".to_string()]);
    }

    #[tokio::test]
    async fn account_deletion_cascades_to_sessions() {
        let pool = pool_with_accounts().await;
        insert(&pool, &session_sample("sess_xx", "ACRN-SESS-A"))
            .await
            .unwrap();
        sqlx::query("DELETE FROM accounts WHERE account_id = ?")
            .bind("ACRN-SESS-A")
            .execute(&pool)
            .await
            .unwrap();
        assert!(get_live(&pool, "sess_xx").await.unwrap().is_none());
    }

    #[tokio::test]
    async fn touch_last_seen_requires_owner() {
        let pool = pool_with_accounts().await;
        insert(&pool, &session_sample("sess_t", "ACRN-SESS-A"))
            .await
            .unwrap();

        // Wrong account is silently a no-op.
        touch_last_seen(&pool, "sess_t", "ACRN-SESS-B", "2099-01-01T00:00:00Z")
            .await
            .unwrap();
        assert_eq!(
            get_live(&pool, "sess_t")
                .await
                .unwrap()
                .unwrap()
                .last_seen_at,
            "2026-05-23T00:00:00Z"
        );

        touch_last_seen(&pool, "sess_t", "ACRN-SESS-A", "2026-05-24T12:00:00Z")
            .await
            .unwrap();
        let got = get_live(&pool, "sess_t").await.unwrap().unwrap();
        assert_eq!(got.last_seen_at, "2026-05-24T12:00:00Z");
    }
}
