//! Control-plane reads and writes.
//!
//! The control plane is one small SQLite file holding identity and billing —
//! never note bodies. It answers two questions for the relay: does this
//! account exist, and which account owns this pairing id. Everything else
//! about a tenant lives in that tenant's own file.

use sqlx::{Executor, FromRow};

use crate::error::DbError;

/// Whether the control plane knows this account. An account absent here is
/// not a tenant; the data plane must never be consulted for it.
pub async fn account_exists(
    executor: impl Executor<'_, Database = sqlx::Sqlite>,
    account_id: &str,
) -> Result<bool, DbError> {
    let row: Option<(i64,)> = sqlx::query_as("SELECT 1 FROM control_accounts WHERE account_id = ?")
        .bind(account_id)
        .fetch_optional(executor)
        .await?;
    Ok(row.is_some())
}

/// Register a tenant account in the control plane. Checkout (or the
/// one-tenant dogfood equivalent) calls this alongside creating the empty
/// tenant file; the two together are what make an account real.
pub async fn insert_account(
    executor: impl Executor<'_, Database = sqlx::Sqlite>,
    account_id: &str,
    polar_customer_id: Option<&str>,
    created_at: &str,
) -> Result<(), DbError> {
    sqlx::query(
        "INSERT INTO control_accounts (account_id, polar_customer_id, created_at) \
         VALUES (?, ?, ?)",
    )
    .bind(account_id)
    .bind(polar_customer_id)
    .bind(created_at)
    .execute(executor)
    .await?;
    Ok(())
}

/// Which account a relay pairing belongs to, per the identity edge. `None`
/// means the pairing id is unknown to the control plane: fail closed, do not
/// go looking in tenant files.
pub async fn pairing_account(
    executor: impl Executor<'_, Database = sqlx::Sqlite>,
    pairing_id: &str,
) -> Result<Option<String>, DbError> {
    let row: Option<(String,)> =
        sqlx::query_as("SELECT account_id FROM relay_pairings WHERE pairing_id = ?")
            .bind(pairing_id)
            .fetch_optional(executor)
            .await?;
    Ok(row.map(|(account_id,)| account_id))
}

/// Record that a pairing belongs to an account. Written when the pairing is
/// registered (provisioning); the pairing row itself is written into the
/// tenant file by the same flow.
pub async fn index_pairing(
    executor: impl Executor<'_, Database = sqlx::Sqlite>,
    pairing_id: &str,
    account_id: &str,
    created_at: &str,
) -> Result<(), DbError> {
    sqlx::query("INSERT INTO relay_pairings (pairing_id, account_id, created_at) VALUES (?, ?, ?)")
        .bind(pairing_id)
        .bind(account_id)
        .bind(created_at)
        .execute(executor)
        .await?;
    Ok(())
}

/// Store (or rotate) an account's provision credential. The secret itself is
/// never stored — only its hash — and the credential is keyed by account, so
/// no server-wide bootstrap credential can exist in this table.
pub async fn set_provision_credential(
    executor: impl Executor<'_, Database = sqlx::Sqlite>,
    account_id: &str,
    secret_hash: &str,
    expires_at: Option<&str>,
    created_at: &str,
) -> Result<(), DbError> {
    sqlx::query(
        "INSERT INTO provision_credentials (account_id, secret_hash, expires_at, created_at) \
         VALUES (?, ?, ?, ?) \
         ON CONFLICT(account_id) DO UPDATE SET \
           secret_hash = excluded.secret_hash, \
           expires_at = excluded.expires_at, \
           created_at = excluded.created_at",
    )
    .bind(account_id)
    .bind(secret_hash)
    .bind(expires_at)
    .bind(created_at)
    .execute(executor)
    .await?;
    Ok(())
}

/// An account's provision credential: the stored hash and, when set, the
/// time it stops working. `None` means the account has no credential —
/// provisioning is refused, not invited to guess.
pub async fn provision_credential(
    executor: impl Executor<'_, Database = sqlx::Sqlite>,
    account_id: &str,
) -> Result<Option<ProvisionCredentialRow>, DbError> {
    let row = sqlx::query_as::<_, ProvisionCredentialRow>(
        "SELECT account_id, secret_hash, expires_at FROM provision_credentials \
         WHERE account_id = ?",
    )
    .bind(account_id)
    .fetch_optional(executor)
    .await?;
    Ok(row)
}

/// The stored half of a provision credential. The secret is presented on
/// each provisioning request and verified against `secret_hash`.
#[derive(Debug, Clone, FromRow)]
pub struct ProvisionCredentialRow {
    pub account_id: String,
    pub secret_hash: String,
    pub expires_at: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pool::{connect, run_control_migrations};

    async fn control() -> crate::DbPool {
        let pool = connect("sqlite::memory:").await.unwrap();
        run_control_migrations(&pool).await.unwrap();
        pool
    }

    #[tokio::test]
    async fn an_unregistered_account_does_not_exist() {
        let pool = control().await;
        assert!(!account_exists(&pool, "ACRN-NONE").await.unwrap());
    }

    #[tokio::test]
    async fn a_registered_account_exists_and_indexes_its_pairings() {
        let pool = control().await;
        insert_account(&pool, "ACRN-ONE", None, "2026-09-07T00:00:00Z")
            .await
            .unwrap();
        assert!(account_exists(&pool, "ACRN-ONE").await.unwrap());

        assert_eq!(pairing_account(&pool, "pair_x").await.unwrap(), None);
        index_pairing(&pool, "pair_x", "ACRN-ONE", "2026-09-07T00:00:00Z")
            .await
            .unwrap();
        assert_eq!(
            pairing_account(&pool, "pair_x").await.unwrap().as_deref(),
            Some("ACRN-ONE")
        );
    }

    #[tokio::test]
    async fn deleting_the_account_takes_its_pairing_index_with_it() {
        let pool = control().await;
        insert_account(&pool, "ACRN-GONE", None, "2026-09-07T00:00:00Z")
            .await
            .unwrap();
        index_pairing(&pool, "pair_gone", "ACRN-GONE", "2026-09-07T00:00:00Z")
            .await
            .unwrap();
        sqlx::query("DELETE FROM control_accounts WHERE account_id = ?")
            .bind("ACRN-GONE")
            .execute(&pool)
            .await
            .unwrap();
        assert_eq!(pairing_account(&pool, "pair_gone").await.unwrap(), None);
    }

    #[tokio::test]
    async fn a_pairing_cannot_index_to_an_unknown_account() {
        let pool = control().await;
        assert!(
            index_pairing(&pool, "pair_y", "ACRN-GHOST", "2026-09-07T00:00:00Z")
                .await
                .is_err()
        );
    }

    #[tokio::test]
    async fn a_provision_credential_is_stored_rotated_and_absent_for_strangers() {
        let pool = control().await;
        insert_account(&pool, "ACRN-ONE", None, "2026-09-07T00:00:00Z")
            .await
            .unwrap();

        assert!(provision_credential(&pool, "ACRN-ONE")
            .await
            .unwrap()
            .is_none());

        set_provision_credential(&pool, "ACRN-ONE", "hash-v1", None, "2026-09-07T00:00:00Z")
            .await
            .unwrap();
        let row = provision_credential(&pool, "ACRN-ONE")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(row.secret_hash, "hash-v1");
        assert_eq!(row.expires_at, None);

        // Rotation replaces the hash; there is still exactly one credential.
        set_provision_credential(
            &pool,
            "ACRN-ONE",
            "hash-v2",
            Some("2027-01-01T00:00:00Z"),
            "2026-09-08T00:00:00Z",
        )
        .await
        .unwrap();
        let row = provision_credential(&pool, "ACRN-ONE")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(row.secret_hash, "hash-v2");
        assert_eq!(row.expires_at.as_deref(), Some("2027-01-01T00:00:00Z"));

        // An unknown account has nothing to verify against.
        assert!(provision_credential(&pool, "ACRN-GHOST")
            .await
            .unwrap()
            .is_none());
    }

    #[tokio::test]
    async fn deleting_the_account_takes_its_provision_credential_with_it() {
        let pool = control().await;
        insert_account(&pool, "ACRN-GONE", None, "2026-09-07T00:00:00Z")
            .await
            .unwrap();
        set_provision_credential(&pool, "ACRN-GONE", "hash", None, "2026-09-07T00:00:00Z")
            .await
            .unwrap();
        sqlx::query("DELETE FROM control_accounts WHERE account_id = ?")
            .bind("ACRN-GONE")
            .execute(&pool)
            .await
            .unwrap();
        assert!(provision_credential(&pool, "ACRN-GONE")
            .await
            .unwrap()
            .is_none());
    }
}
