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

/// Forget that a pairing belongs to an account. Written when the pairing is
/// revoked: an indexed pairing that no longer authenticates must not keep
/// resolving to its tenant, or a stale bearer keeps a live door.
pub async fn remove_pairing_index(
    executor: impl Executor<'_, Database = sqlx::Sqlite>,
    pairing_id: &str,
) -> Result<u64, DbError> {
    let result = sqlx::query("DELETE FROM relay_pairings WHERE pairing_id = ?")
        .bind(pairing_id)
        .execute(executor)
        .await?;
    Ok(result.rows_affected())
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

// ── OAuth edge ────────────────────────────────────────────────────────────────

/// The account a GitHub subject is allowlisted to. `None` means unknown —
/// the subject is refused. Consulted per request, so removing a row kills a
/// live token's access on its next use.
pub async fn allowlist_account(
    executor: impl Executor<'_, Database = sqlx::Sqlite>,
    subject: &str,
) -> Result<Option<String>, DbError> {
    let row: Option<(String,)> =
        sqlx::query_as("SELECT account_id FROM oauth_allowlist WHERE subject = ?")
            .bind(subject)
            .fetch_optional(executor)
            .await?;
    Ok(row.map(|(account_id,)| account_id))
}

/// Bind an immutable GitHub subject to an account, deliberately. The
/// operator path seeds this for dogfood; checkout's claim flow will write
/// the same rows.
pub async fn allowlist_bind(
    executor: impl Executor<'_, Database = sqlx::Sqlite>,
    subject: &str,
    account_id: &str,
    bound_at: &str,
) -> Result<(), DbError> {
    sqlx::query(
        "INSERT INTO oauth_allowlist (subject, account_id, bound_at) VALUES (?, ?, ?)          ON CONFLICT(subject) DO UPDATE SET account_id = excluded.account_id,            bound_at = excluded.bound_at",
    )
    .bind(subject)
    .bind(account_id)
    .bind(bound_at)
    .execute(executor)
    .await?;
    Ok(())
}

/// A dynamically registered OAuth client.
#[derive(Debug, Clone, FromRow)]
pub struct OAuthClientRow {
    pub client_id: String,
    /// JSON array of exact-match redirect URIs.
    pub redirect_uris: String,
    pub client_name: Option<String>,
    pub created_at: String,
    pub last_used_at: Option<String>,
}

pub async fn insert_oauth_client(
    executor: impl Executor<'_, Database = sqlx::Sqlite>,
    row: &OAuthClientRow,
) -> Result<(), DbError> {
    sqlx::query(
        "INSERT INTO oauth_clients (client_id, redirect_uris, client_name, created_at, last_used_at)          VALUES (?, ?, ?, ?, ?)",
    )
    .bind(&row.client_id)
    .bind(&row.redirect_uris)
    .bind(&row.client_name)
    .bind(&row.created_at)
    .bind(&row.last_used_at)
    .execute(executor)
    .await?;
    Ok(())
}

pub async fn get_oauth_client(
    executor: impl Executor<'_, Database = sqlx::Sqlite>,
    client_id: &str,
) -> Result<Option<OAuthClientRow>, DbError> {
    let row = sqlx::query_as::<_, OAuthClientRow>(
        "SELECT client_id, redirect_uris, client_name, created_at, last_used_at          FROM oauth_clients WHERE client_id = ?",
    )
    .bind(client_id)
    .fetch_optional(executor)
    .await?;
    Ok(row)
}

/// Stamp a client's last use. Best-effort bookkeeping.
pub async fn touch_oauth_client(
    executor: impl Executor<'_, Database = sqlx::Sqlite>,
    client_id: &str,
    at: &str,
) -> Result<(), DbError> {
    sqlx::query("UPDATE oauth_clients SET last_used_at = ? WHERE client_id = ?")
        .bind(at)
        .bind(client_id)
        .execute(executor)
        .await?;
    Ok(())
}

/// One in-flight authorization: the relay's state on the GitHub hop, bound
/// to everything the token endpoint will later need.
#[derive(Debug, Clone, FromRow)]
pub struct OAuthPendingRow {
    pub state: String,
    pub client_id: String,
    pub redirect_uri: String,
    pub client_state: String,
    pub code_challenge: String,
    pub code_challenge_method: String,
    pub created_at: String,
}

pub async fn insert_oauth_pending(
    executor: impl Executor<'_, Database = sqlx::Sqlite>,
    row: &OAuthPendingRow,
) -> Result<(), DbError> {
    sqlx::query(
        "INSERT INTO oauth_pending (state, client_id, redirect_uri, client_state,          code_challenge, code_challenge_method, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&row.state)
    .bind(&row.client_id)
    .bind(&row.redirect_uri)
    .bind(&row.client_state)
    .bind(&row.code_challenge)
    .bind(&row.code_challenge_method)
    .bind(&row.created_at)
    .execute(executor)
    .await?;
    Ok(())
}

/// Take a pending authorization out, consuming it. Returns `None` for an
/// unknown, expired, or already-consumed state — the safe reading of all
/// three is refusal.
pub async fn take_oauth_pending(
    executor: impl Executor<'_, Database = sqlx::Sqlite>,
    state: &str,
    now: &str,
) -> Result<Option<OAuthPendingRow>, DbError> {
    let row = sqlx::query_as::<_, OAuthPendingRow>(
        "DELETE FROM oauth_pending WHERE state = ? AND created_at > ?          RETURNING state, client_id, redirect_uri, client_state, code_challenge,            code_challenge_method, created_at",
    )
    .bind(state)
    .bind(expiry_cutoff(now))
    .fetch_optional(executor)
    .await?;
    Ok(row)
}

/// `now - 10 minutes`, lexicographic on RFC 3339: pending authorizations
/// older than this are dead.
fn expiry_cutoff(now: &str) -> String {
    match time::OffsetDateTime::parse(now, &time::format_description::well_known::Rfc3339) {
        Ok(at) => at
            .checked_sub(time::Duration::minutes(10))
            .unwrap_or(at)
            .format(&time::format_description::well_known::Rfc3339)
            .unwrap_or_default(),
        Err(_) => String::new(),
    }
}

/// One issued authorization code, stored hashed.
#[derive(Debug, Clone, FromRow)]
pub struct OAuthCodeRow {
    pub code_hash: String,
    pub client_id: String,
    pub redirect_uri: String,
    pub subject: String,
    pub account_id: String,
    pub code_challenge: String,
    pub code_challenge_method: String,
    pub created_at: String,
    pub expires_at: String,
    pub used_at: Option<String>,
}

pub async fn insert_oauth_code(
    executor: impl Executor<'_, Database = sqlx::Sqlite>,
    row: &OAuthCodeRow,
) -> Result<(), DbError> {
    sqlx::query(
        "INSERT INTO oauth_codes (code_hash, client_id, redirect_uri, subject, account_id,          code_challenge, code_challenge_method, created_at, expires_at, used_at)          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)",
    )
    .bind(&row.code_hash)
    .bind(&row.client_id)
    .bind(&row.redirect_uri)
    .bind(&row.subject)
    .bind(&row.account_id)
    .bind(&row.code_challenge)
    .bind(&row.code_challenge_method)
    .bind(&row.created_at)
    .bind(&row.expires_at)
    .execute(executor)
    .await?;
    Ok(())
}

/// Redeem an authorization code: exactly once, only while unexpired. The
/// update and the read are one statement, so a replay racing a first use
/// sees the code already consumed.
pub async fn redeem_oauth_code(
    executor: impl Executor<'_, Database = sqlx::Sqlite>,
    code_hash: &str,
    now: &str,
) -> Result<Option<OAuthCodeRow>, DbError> {
    let row = sqlx::query_as::<_, OAuthCodeRow>(
        "UPDATE oauth_codes SET used_at = ?          WHERE code_hash = ? AND used_at IS NULL AND expires_at > ?          RETURNING code_hash, client_id, redirect_uri, subject, account_id,            code_challenge, code_challenge_method, created_at, expires_at, used_at",
    )
    .bind(now)
    .bind(code_hash)
    .bind(now)
    .fetch_optional(executor)
    .await?;
    Ok(row)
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

    #[tokio::test]
    async fn the_allowlist_resolves_subjects_and_binds_deliberately() {
        let pool = control().await;
        insert_account(&pool, "ACRN-ONE", None, "2026-09-07T00:00:00Z")
            .await
            .unwrap();
        assert_eq!(allowlist_account(&pool, "111").await.unwrap(), None);

        allowlist_bind(&pool, "111", "ACRN-ONE", "2026-09-07T00:00:00Z")
            .await
            .unwrap();
        assert_eq!(
            allowlist_account(&pool, "111").await.unwrap().as_deref(),
            Some("ACRN-ONE")
        );

        // Rebinding moves the subject, deliberately (a user re-linking).
        insert_account(&pool, "ACRN-TWO", None, "2026-09-07T00:00:00Z")
            .await
            .unwrap();
        allowlist_bind(&pool, "111", "ACRN-TWO", "2026-09-08T00:00:00Z")
            .await
            .unwrap();
        assert_eq!(
            allowlist_account(&pool, "111").await.unwrap().as_deref(),
            Some("ACRN-TWO")
        );

        // Unknown subjects resolve to nothing.
        assert_eq!(allowlist_account(&pool, "999").await.unwrap(), None);
    }

    #[tokio::test]
    async fn deleting_the_account_takes_its_allowlist_row_with_it() {
        let pool = control().await;
        insert_account(&pool, "ACRN-GONE", None, "2026-09-07T00:00:00Z")
            .await
            .unwrap();
        allowlist_bind(&pool, "111", "ACRN-GONE", "2026-09-07T00:00:00Z")
            .await
            .unwrap();
        sqlx::query("DELETE FROM control_accounts WHERE account_id = ?")
            .bind("ACRN-GONE")
            .execute(&pool)
            .await
            .unwrap();
        assert_eq!(allowlist_account(&pool, "111").await.unwrap(), None);
    }

    fn pending(state: &str) -> OAuthPendingRow {
        OAuthPendingRow {
            state: state.into(),
            client_id: "mcp_test".into(),
            redirect_uri: "https://claude.example/callback".into(),
            client_state: "client-state".into(),
            code_challenge: "challenge".into(),
            code_challenge_method: "S256".into(),
            created_at: "2026-09-07T00:00:00Z".into(),
        }
    }

    #[tokio::test]
    async fn a_pending_authorization_is_taken_exactly_once_and_only_while_fresh() {
        let pool = control().await;
        insert_oauth_pending(&pool, &pending("st1")).await.unwrap();

        let taken = take_oauth_pending(&pool, "st1", "2026-09-07T00:01:00Z")
            .await
            .unwrap()
            .expect("fresh pending is consumable");
        assert_eq!(taken.client_state, "client-state");

        // Consumed: the second take is empty.
        assert!(take_oauth_pending(&pool, "st1", "2026-09-07T00:01:00Z")
            .await
            .unwrap()
            .is_none());

        // Stale: never consumable.
        insert_oauth_pending(&pool, &pending("st2")).await.unwrap();
        assert!(take_oauth_pending(&pool, "st2", "2026-09-08T00:00:00Z")
            .await
            .unwrap()
            .is_none());
    }

    #[tokio::test]
    async fn a_code_redeems_exactly_once_and_only_while_unexpired() {
        let pool = control().await;
        insert_oauth_code(
            &pool,
            &OAuthCodeRow {
                code_hash: "hash1".into(),
                client_id: "mcp_test".into(),
                redirect_uri: "https://claude.example/callback".into(),
                subject: "111".into(),
                account_id: "ACRN-ONE".into(),
                code_challenge: "challenge".into(),
                code_challenge_method: "S256".into(),
                created_at: "2026-09-07T00:00:00Z".into(),
                expires_at: "2026-09-07T01:00:00Z".into(),
                used_at: None,
            },
        )
        .await
        .unwrap();

        let redeemed = redeem_oauth_code(&pool, "hash1", "2026-09-07T00:30:00Z")
            .await
            .unwrap()
            .expect("unexpired code redeems once");
        assert_eq!(redeemed.subject, "111");

        // Replay: already used.
        assert!(redeem_oauth_code(&pool, "hash1", "2026-09-07T00:30:00Z")
            .await
            .unwrap()
            .is_none());
    }

    #[tokio::test]
    async fn an_expired_code_never_redeems() {
        let pool = control().await;
        insert_oauth_code(
            &pool,
            &OAuthCodeRow {
                code_hash: "hash2".into(),
                client_id: "mcp_test".into(),
                redirect_uri: "https://claude.example/callback".into(),
                subject: "111".into(),
                account_id: "ACRN-ONE".into(),
                code_challenge: "challenge".into(),
                code_challenge_method: "S256".into(),
                created_at: "2026-09-07T00:00:00Z".into(),
                expires_at: "2026-09-07T01:00:00Z".into(),
                used_at: None,
            },
        )
        .await
        .unwrap();
        assert!(redeem_oauth_code(&pool, "hash2", "2026-09-07T02:00:00Z")
            .await
            .unwrap()
            .is_none());
    }

    #[tokio::test]
    async fn oauth_clients_round_trip() {
        let pool = control().await;
        insert_oauth_client(
            &pool,
            &OAuthClientRow {
                client_id: "mcp_abc".into(),
                redirect_uris: r#"["https://claude.example/callback"]"#.into(),
                client_name: Some("Claude".into()),
                created_at: "2026-09-07T00:00:00Z".into(),
                last_used_at: None,
            },
        )
        .await
        .unwrap();
        let row = get_oauth_client(&pool, "mcp_abc").await.unwrap().unwrap();
        assert_eq!(row.client_name.as_deref(), Some("Claude"));
        touch_oauth_client(&pool, "mcp_abc", "2026-09-07T01:00:00Z")
            .await
            .unwrap();
        assert_eq!(
            get_oauth_client(&pool, "mcp_abc")
                .await
                .unwrap()
                .unwrap()
                .last_used_at
                .as_deref(),
            Some("2026-09-07T01:00:00Z")
        );
        assert!(get_oauth_client(&pool, "mcp_missing")
            .await
            .unwrap()
            .is_none());
    }
}
