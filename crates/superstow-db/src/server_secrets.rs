//! Random values this server keeps to itself, made once by
//! `migrations/041_server_secret.sql`. Never sent to anyone.

use crate::error::DbError;
use crate::pool::DbPool;

/// The value made for the derivation that never leaves the server: an
/// unknown account number's login salt.
pub const LOGIN_PARAMS: &str = "login_params";

/// The secret stored under `name`. A missing one is an error: the migration
/// makes every secret this server uses.
pub async fn get(pool: &DbPool, name: &str) -> Result<String, DbError> {
    Ok(
        sqlx::query_scalar("SELECT value FROM server_secrets WHERE name = ?")
            .bind(name)
            .fetch_one(pool)
            .await?,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pool::test_pool;

    /// Each database makes its own, so two servers never share one.
    #[tokio::test]
    async fn every_database_makes_its_own_login_params_secret() {
        let a = get(&test_pool().await, LOGIN_PARAMS).await.unwrap();
        let b = get(&test_pool().await, LOGIN_PARAMS).await.unwrap();
        assert_eq!(a.len(), 64);
        assert_ne!(a, b);
    }
}
