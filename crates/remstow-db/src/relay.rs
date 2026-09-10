//! Per-account state for a remote copy of the shared set.

use serde::{Deserialize, Serialize};
use sqlx::{Executor, FromRow};

use crate::error::DbError;

#[derive(Debug, Clone, FromRow, Serialize, Deserialize)]
pub struct RelayStateRow {
    pub account_id: String,
    pub as_of: String,
    pub digest: String,
}

pub async fn get(
    executor: impl Executor<'_, Database = sqlx::Sqlite>,
    account_id: &str,
) -> Result<Option<RelayStateRow>, DbError> {
    let row = sqlx::query_as::<_, RelayStateRow>(
        "SELECT account_id, as_of, digest FROM relay_state WHERE account_id = ?",
    )
    .bind(account_id)
    .fetch_optional(executor)
    .await?;
    Ok(row)
}

pub async fn upsert(
    executor: impl Executor<'_, Database = sqlx::Sqlite>,
    account_id: &str,
    as_of: &str,
    digest: &str,
) -> Result<(), DbError> {
    sqlx::query(
        "INSERT INTO relay_state (account_id, as_of, digest) VALUES (?, ?, ?) \
         ON CONFLICT(account_id) DO UPDATE SET as_of = excluded.as_of, digest = excluded.digest",
    )
    .bind(account_id)
    .bind(as_of)
    .bind(digest)
    .execute(executor)
    .await?;
    Ok(())
}

/// Drop the stored digest with the copy. A purge that leaves the digest
/// makes the next apply of the same set a no-op, so a re-provisioned
/// desktop pushes and the relay stays empty.
pub async fn delete(
    executor: impl Executor<'_, Database = sqlx::Sqlite>,
    account_id: &str,
) -> Result<(), DbError> {
    sqlx::query("DELETE FROM relay_state WHERE account_id = ?")
        .bind(account_id)
        .execute(executor)
        .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::accounts::{self, tests::sample};
    use crate::pool::test_pool;

    #[tokio::test]
    async fn upsert_overwrites_for_the_same_account() {
        let pool = test_pool().await;
        accounts::insert(&pool, &sample("ACRN-RLY")).await.unwrap();
        upsert(&pool, "ACRN-RLY", "2026-01-01T00:00:00Z", "aaa")
            .await
            .unwrap();
        upsert(&pool, "ACRN-RLY", "2026-01-02T00:00:00Z", "bbb")
            .await
            .unwrap();
        let got = get(&pool, "ACRN-RLY").await.unwrap().unwrap();
        assert_eq!(got.as_of, "2026-01-02T00:00:00Z");
        assert_eq!(got.digest, "bbb");
    }

    #[tokio::test]
    async fn delete_drops_the_digest() {
        let pool = test_pool().await;
        accounts::insert(&pool, &sample("ACRN-RLY")).await.unwrap();
        upsert(&pool, "ACRN-RLY", "2026-01-01T00:00:00Z", "aaa")
            .await
            .unwrap();
        delete(&pool, "ACRN-RLY").await.unwrap();
        assert!(get(&pool, "ACRN-RLY").await.unwrap().is_none());
    }

    #[tokio::test]
    async fn missing_account_is_none() {
        let pool = test_pool().await;
        assert!(get(&pool, "ACRN-NOPE").await.unwrap().is_none());
    }
}
