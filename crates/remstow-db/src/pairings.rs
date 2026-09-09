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

/// Update a pairing's rate limits. Account-scoped; returns `true` if a row
/// changed. Callers bound the values before calling.
pub async fn update_limits(
    pool: &DbPool,
    pairing_id: &str,
    account_id: &str,
    rate_limit_per_minute: i64,
    auto_accept_hourly_cap: i64,
) -> Result<bool, DbError> {
    let result = sqlx::query(
        "UPDATE mcp_pairings SET rate_limit_per_minute = ?, auto_accept_hourly_cap = ? \
         WHERE pairing_id = ? AND account_id = ? AND revoked_at IS NULL",
    )
    .bind(rate_limit_per_minute)
    .bind(auto_accept_hourly_cap)
    .bind(pairing_id)
    .bind(account_id)
    .execute(pool)
    .await?;
    Ok(result.rows_affected() > 0)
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

/// Insert, or replace an existing row with the same id. The relay's desktop
/// pairing record is written idempotently — a re-provision after a crash
/// must overwrite, not fail on the primary key.
pub async fn insert_or_replace(pool: &DbPool, row: &PairingRow) -> Result<(), DbError> {
    bind_row(
        sqlx::query(&format!(
            "INSERT OR REPLACE INTO mcp_pairings {INSERT_COLUMNS} VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
        )),
        row,
    )
    .execute(pool)
    .await?;
    Ok(())
}

/// Replace a pairing's bearer hash and expiry, keeping everything else.
///
/// This is a rotation, not a new pairing. The row keeps its id, its label, its
/// limits and — the part that matters — its wrapped key material, so an agent's
/// configuration needs one field changed rather than a fresh pairing set up
/// from scratch. A rotation that forced a new pairing would be a rotation
/// nobody performs.
///
/// Refuses a revoked pairing: re-minting one would quietly resurrect access the
/// user had deliberately ended.
pub async fn remint(
    pool: &DbPool,
    pairing_id: &str,
    account_id: &str,
    bearer_token_hash: &str,
    expires_at: Option<&str>,
) -> Result<bool, DbError> {
    let result = sqlx::query(
        "UPDATE mcp_pairings SET bearer_token_hash = ?, expires_at = ? \
         WHERE pairing_id = ? AND account_id = ? AND revoked_at IS NULL",
    )
    .bind(bearer_token_hash)
    .bind(expires_at)
    .bind(pairing_id)
    .bind(account_id)
    .execute(pool)
    .await?;
    Ok(result.rows_affected() > 0)
}

pub async fn get_by_id(
    pool: &DbPool,
    pairing_id: &str,
    account_id: &str,
) -> Result<Option<PairingRow>, DbError> {
    let row = sqlx::query_as::<_, PairingRow>(
        "SELECT * FROM mcp_pairings WHERE pairing_id = ? AND account_id = ?",
    )
    .bind(pairing_id)
    .bind(account_id)
    .fetch_optional(pool)
    .await?;
    Ok(row)
}

/// Lookup for the MCP server: the MCP request arrives with a bearer
/// token whose first half is the pairing_id; there is no account_id
/// context until the row is fetched. Strictly internal — the HTTP API
/// never calls this.
pub async fn get_by_id_no_account_check(
    pool: &DbPool,
    pairing_id: &str,
) -> Result<Option<PairingRow>, DbError> {
    let row = sqlx::query_as::<_, PairingRow>("SELECT * FROM mcp_pairings WHERE pairing_id = ?")
        .bind(pairing_id)
        .fetch_optional(pool)
        .await?;
    Ok(row)
}

pub async fn list_for_account(pool: &DbPool, account_id: &str) -> Result<Vec<PairingRow>, DbError> {
    let rows = sqlx::query_as::<_, PairingRow>(
        "SELECT * FROM mcp_pairings WHERE account_id = ? ORDER BY created_at DESC",
    )
    .bind(account_id)
    .fetch_all(pool)
    .await?;
    Ok(rows)
}

/// Revoke a pairing belonging to `account_id`. Sets `revoked_at` and
/// NULLs the three secret-material columns. Returns `true` if a row
/// matched both the pairing id and the owning account.
pub async fn revoke(
    pool: &DbPool,
    pairing_id: &str,
    account_id: &str,
    when: &str,
) -> Result<bool, DbError> {
    let result = sqlx::query(
        "UPDATE mcp_pairings \
         SET revoked_at = ?, wrapped_content_key = NULL, pairing_key = NULL, \
             bearer_token_hash = NULL \
         WHERE pairing_id = ? AND account_id = ?",
    )
    .bind(when)
    .bind(pairing_id)
    .bind(account_id)
    .execute(pool)
    .await?;
    Ok(result.rows_affected() > 0)
}

/// Mark a pairing's `last_used_at`. Called by the MCP server after a
/// successful tool call. No account_id check here — the MCP server has
/// already authenticated the pairing via [`get_by_id_no_account_check`]
/// and verified the bearer token; demanding account_id again would force
/// an extra fetch for no security gain.
pub async fn touch_last_used(pool: &DbPool, pairing_id: &str, when: &str) -> Result<(), DbError> {
    sqlx::query("UPDATE mcp_pairings SET last_used_at = ? WHERE pairing_id = ?")
        .bind(when)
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

    async fn pool_with_two_accounts() -> DbPool {
        let pool = test_pool().await;
        accounts::insert(&pool, &account_sample("ACRN-PA"))
            .await
            .unwrap();
        accounts::insert(&pool, &account_sample("ACRN-PB"))
            .await
            .unwrap();
        pool
    }

    #[tokio::test]
    async fn insert_and_get() {
        let pool = pool_with_account("ACRN-PAIR").await;
        insert(&pool, &pairing_sample("pair_aaa", "ACRN-PAIR"))
            .await
            .unwrap();
        let got = get_by_id(&pool, "pair_aaa", "ACRN-PAIR")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(got.label, "Claude Code (dev)");
    }

    #[tokio::test]
    async fn other_account_cannot_see_pairing() {
        let pool = pool_with_two_accounts().await;
        insert(&pool, &pairing_sample("pair_x", "ACRN-PA"))
            .await
            .unwrap();
        assert!(get_by_id(&pool, "pair_x", "ACRN-PB")
            .await
            .unwrap()
            .is_none());
    }

    #[tokio::test]
    async fn revoke_nulls_secrets_for_owner_only() {
        let pool = pool_with_two_accounts().await;
        insert(&pool, &pairing_sample("pair_r", "ACRN-PA"))
            .await
            .unwrap();

        // Wrong owner: no-op.
        assert!(!revoke(&pool, "pair_r", "ACRN-PB", "2026-05-24T00:00:00Z")
            .await
            .unwrap());
        assert!(get_by_id(&pool, "pair_r", "ACRN-PA")
            .await
            .unwrap()
            .unwrap()
            .wrapped_content_key
            .is_some());

        // Owner: revokes.
        assert!(revoke(&pool, "pair_r", "ACRN-PA", "2026-05-24T00:00:00Z")
            .await
            .unwrap());
        let got = get_by_id(&pool, "pair_r", "ACRN-PA")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(got.revoked_at.as_deref(), Some("2026-05-24T00:00:00Z"));
        assert!(got.wrapped_content_key.is_none());
        assert!(got.pairing_key.is_none());
        assert!(got.bearer_token_hash.is_none());
        assert_eq!(got.label, "Claude Code (dev)");
    }

    #[tokio::test]
    async fn list_returns_revoked_too() {
        let pool = pool_with_account("ACRN-LREV").await;
        insert(&pool, &pairing_sample("pair_active", "ACRN-LREV"))
            .await
            .unwrap();
        insert(&pool, &pairing_sample("pair_revoked", "ACRN-LREV"))
            .await
            .unwrap();
        revoke(&pool, "pair_revoked", "ACRN-LREV", "2026-05-24T00:00:00Z")
            .await
            .unwrap();

        let list = list_for_account(&pool, "ACRN-LREV").await.unwrap();
        assert_eq!(list.len(), 2);
    }
}
