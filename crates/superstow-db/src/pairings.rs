use crate::error::DbError;
use crate::pool::DbPool;

/// Insert a bare pairing row (no keys, no bearer), for tests whose rows need a
/// pairing to point at: `proposals.pairing_id` is a foreign key onto
/// `mcp_pairings`. The app itself creates pairings only as bridges.
#[cfg(any(test, feature = "test-support"))]
pub async fn insert_for_tests(
    pool: &DbPool,
    pairing_id: &str,
    account_id: &str,
    created_at: &str,
) -> Result<(), DbError> {
    sqlx::query(
        "INSERT INTO mcp_pairings (pairing_id, account_id, label, created_at) \
         VALUES (?, ?, 'test pairing', ?)",
    )
    .bind(pairing_id)
    .bind(account_id)
    .bind(created_at)
    .execute(pool)
    .await?;
    Ok(())
}

/// Mark a pairing's `last_used_at`, and the client version it reported if
/// any (`None` keeps the last one seen). Called after a bridge's bearer token
/// has been verified against its row. No account_id check here: the caller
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

    pub(crate) async fn pool_with_account(account_id: &str) -> DbPool {
        let pool = test_pool().await;
        accounts::insert(&pool, &account_sample(account_id))
            .await
            .unwrap();
        pool
    }
}
