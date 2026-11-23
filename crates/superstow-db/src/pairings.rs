use serde::{Deserialize, Serialize};
use sqlx::FromRow;

use crate::error::DbError;
use crate::pool::DbPool;

#[derive(Debug, Clone, FromRow, Serialize, Deserialize)]
pub struct PairingRow {
    pub pairing_id: String,
    pub account_id: String,
    pub label: String,
    /// NULL after revocation.
    pub wrapped_content_key: Option<String>,
    /// NULL after revocation.
    pub pairing_key: Option<String>,
    /// NULL after revocation.
    pub bearer_token_hash: Option<String>,
    pub created_at: String,
    pub last_used_at: Option<String>,
    pub revoked_at: Option<String>,
    /// When the bearer stops being accepted. `None` never expires.
    pub expires_at: Option<String>,
    /// Per-pairing rate limits (tunable in Settings). `None` reads back as the
    /// DB default (60/min, 240/hr); the limiter/budget apply that fallback.
    pub rate_limit_per_minute: Option<i64>,
    pub auto_accept_hourly_cap: Option<i64>,
}

/// The full column list, shared by both insert forms so a new column cannot
/// be added to the row struct and missed by one of them. The two limit
/// columns are written explicitly (NULL when unset) rather than omitted —
/// same result, one shape to keep in step.
const INSERT_COLUMNS: &str = "(pairing_id, account_id, label, wrapped_content_key, pairing_key, \
     bearer_token_hash, created_at, last_used_at, revoked_at, expires_at, \
     rate_limit_per_minute, auto_accept_hourly_cap)";

fn bind_row<'q>(
    query: sqlx::query::Query<'q, sqlx::Sqlite, sqlx::sqlite::SqliteArguments<'q>>,
    row: &'q PairingRow,
) -> sqlx::query::Query<'q, sqlx::Sqlite, sqlx::sqlite::SqliteArguments<'q>> {
    query
        .bind(&row.pairing_id)
        .bind(&row.account_id)
        .bind(&row.label)
        .bind(&row.wrapped_content_key)
        .bind(&row.pairing_key)
        .bind(&row.bearer_token_hash)
        .bind(&row.created_at)
        .bind(&row.last_used_at)
        .bind(&row.revoked_at)
        .bind(&row.expires_at)
        .bind(row.rate_limit_per_minute)
        .bind(row.auto_accept_hourly_cap)
}

pub async fn insert(pool: &DbPool, row: &PairingRow) -> Result<(), DbError> {
    bind_row(
        sqlx::query(&format!(
            "INSERT INTO mcp_pairings {INSERT_COLUMNS} VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
        )),
        row,
    )
    .execute(pool)
    .await?;
    Ok(())
}

/// Mark a pairing's `last_used_at`, and the client version it reported if
/// any (`None` keeps the last one seen). Called after a bridge's bearer token
/// has been verified against its row. No account_id check here — the caller
/// has already authenticated the pairing; demanding account_id again would
/// force an extra fetch for no security gain.
pub async fn touch_last_used(
    pool: &DbPool,
    pairing_id: &str,
    when: &str,
    client_version: Option<&str>,
) -> Result<(), DbError> {
    sqlx::query(
        "UPDATE mcp_pairings SET last_used_at = ?, \
           client_version = COALESCE(?, client_version) WHERE pairing_id = ?",
    )
    .bind(when)
    .bind(client_version)
    .bind(pairing_id)
    .execute(pool)
    .await?;
    Ok(())
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::accounts::{self, tests::sample as account_sample};
    use crate::pool::test_pool;

    pub(crate) fn pairing_sample(pairing_id: &str, account_id: &str) -> PairingRow {
        PairingRow {
            pairing_id: pairing_id.into(),
            account_id: account_id.into(),
            label: "Claude Code (dev)".into(),
            wrapped_content_key: Some("wrapped".into()),
            pairing_key: Some("pkey".into()),
            bearer_token_hash: Some("hash".into()),
            created_at: "2026-05-23T00:00:00Z".into(),
            last_used_at: None,
            revoked_at: None,
            expires_at: None,
            rate_limit_per_minute: None,
            auto_accept_hourly_cap: None,
        }
    }

    pub(crate) async fn pool_with_account(account_id: &str) -> DbPool {
        let pool = test_pool().await;
        accounts::insert(&pool, &account_sample(account_id))
            .await
            .unwrap();
        pool
    }
}
