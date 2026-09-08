//! MCP pairing reads.
//!
//! Two shapes, deliberately distinct:
//!
//! - [`Engine::get_pairing`] is account-scoped, like every other read here.
//! - [`Engine::resolve_pairing`] is not, because a pairing id arriving on an
//!   MCP request is what *establishes* the account — there is no scope to check
//!   against yet. It is the pairing analogue of
//!   [`Engine::resolve_session`](crate::Engine::resolve_session), and callers
//!   must treat the row's `account_id` as the authenticated identity for
//!   everything that follows.
//!
//! The underlying db layer exposes an unscoped `get_by_id_no_account_check`.
//! Wrapping that as-is would launder a scoping hole through the seam, so the
//! scoped read here goes through the scoped db function and the unscoped one is
//! reachable only via the explicitly-named `resolve_pairing`.

use mondview_core::{generate_pairing_bearer, new_pairing_id};
use mondview_db::pairings::{self, PairingRow};

use crate::error::{EngineError, EngineResult};
use crate::input::PairingCreateInput;
use crate::{now_iso, Engine};

/// Bounds the Settings UI enforces and the engine re-checks. A pairing may not
/// exceed these regardless of which adapter sets them.
const MIN_RATE_LIMIT_PER_MINUTE: i64 = 1;
const MAX_RATE_LIMIT_PER_MINUTE: i64 = 600;
const MIN_AUTO_ACCEPT_HOURLY_CAP: i64 = 0;
const MAX_AUTO_ACCEPT_HOURLY_CAP: i64 = 2000;

/// Bounds on how long a bearer may be asked to live.
///
/// The ceiling is not a security boundary — `None` still means never — but a
/// value beyond it is almost certainly a typo or a unit mistake, and a pairing
/// that silently outlives its owner's intent is the failure this column exists
/// to prevent.
const MIN_TTL_DAYS: i64 = 1;
const MAX_TTL_DAYS: i64 = 3650;

/// `now + ttl_days`, or `None` for a bearer that never expires.
fn expiry_from_ttl(ttl_days: Option<i64>) -> EngineResult<Option<String>> {
    let Some(days) = ttl_days else {
        return Ok(None);
    };
    if !(MIN_TTL_DAYS..=MAX_TTL_DAYS).contains(&days) {
        return Err(EngineError::invalid_input(
            "ttl_days must be 1-3650, or omitted for a bearer that never expires",
        ));
    }
    let at = time::OffsetDateTime::now_utc() + time::Duration::days(days);
    at.format(&time::format_description::well_known::Rfc3339)
        .map(Some)
        .map_err(|_| EngineError::invalid_input("could not compute an expiry"))
}

impl Engine {
    /// One pairing owned by this account, or `None`.
    pub async fn get_pairing(
        &self,
        account_id: &str,
        pairing_id: &str,
    ) -> EngineResult<Option<PairingRow>> {
        Ok(pairings::get_by_id(&self.db, pairing_id, account_id).await?)
    }

    /// Pairings for the account.
    pub async fn list_pairings(&self, account_id: &str) -> EngineResult<Vec<PairingRow>> {
        Ok(pairings::list_for_account(&self.db, account_id).await?)
    }

    /// Resolve a pairing id to its row **without** an account scope — the
    /// authentication entry point. See the module docs.
    pub async fn resolve_pairing(&self, pairing_id: &str) -> EngineResult<Option<PairingRow>> {
        Ok(pairings::get_by_id_no_account_check(&self.db, pairing_id).await?)
    }

    /// Stamp a pairing's last-used time. Best-effort auth bookkeeping.
    pub async fn touch_pairing_used(&self, pairing_id: &str, at: &str) -> EngineResult<()> {
        pairings::touch_last_used(&self.db, pairing_id, at).await?;
        Ok(())
    }

    /* ───────────────────────────── writes ───────────────────────────── */

    /// Mint a pairing: validate, generate the id and bearer token, and persist.
    /// Returns the stored row plus the **plaintext bearer token**, which is only
    /// knowable at mint time — the caller must surface it once and never again
    /// (only its hash is stored).
    ///
    /// The row is re-read rather than returned as constructed: the limit columns
    /// are populated by SQL defaults that `pairings::insert` does not carry from
    /// the row it is handed, so only a read-back is authoritative. Same query
    /// count as the handler this replaces.
    pub async fn create_pairing(
        &self,
        account_id: &str,
        input: PairingCreateInput,
    ) -> EngineResult<(PairingRow, String)> {
        let pairing_id = new_pairing_id();
        self.create_pairing_with_id(account_id, &pairing_id, input)
            .await
    }

    /// Create a pairing under a caller-minted id.
    ///
    /// The normal path mints the id internally. The relay's provision path
    /// is the one caller that needs the id *before* the row exists: it
    /// seals the pairing's key material under the server's at-rest key with
    /// an associated-data binding to `(account, pairing)`, so the seal has
    /// to know the id first. Like [`Engine::create_proposal`], the caller
    /// mints and the engine still enforces scope — the row lands under
    /// `account_id` or not at all, whatever id was handed in.
    pub async fn create_pairing_with_id(
        &self,
        account_id: &str,
        pairing_id: &str,
        input: PairingCreateInput,
    ) -> EngineResult<(PairingRow, String)> {
        if input.label.is_empty() || input.label.len() > 64 {
            return Err(EngineError::invalid_input("label must be 1–64 characters"));
        }
        if input.wrapped_content_key.is_empty() {
            return Err(EngineError::invalid_input(
                "wrapped_content_key is required",
            ));
        }
        if input.pairing_key.is_empty() {
            return Err(EngineError::invalid_input("pairing_key is required"));
        }

        let expires_at = expiry_from_ttl(input.ttl_days)?;
        let (bearer_token, bearer_token_hash) = generate_pairing_bearer(pairing_id);

        pairings::insert(
            &self.db,
            &PairingRow {
                pairing_id: pairing_id.to_string(),
                account_id: account_id.to_string(),
                label: input.label,
                wrapped_content_key: Some(input.wrapped_content_key),
                pairing_key: Some(input.pairing_key),
                bearer_token_hash: Some(bearer_token_hash),
                created_at: now_iso(),
                last_used_at: None,
                revoked_at: None,
                expires_at,
                rate_limit_per_minute: None,
                auto_accept_hourly_cap: None,
            },
        )
        .await?;

        let row = pairings::get_by_id(&self.db, pairing_id, account_id)
            .await?
            .ok_or_else(|| EngineError::not_found("pairing not found after insert"))?;
        Ok((row, bearer_token))
    }

    /// Rotate a pairing's bearer, keeping the pairing itself.
    ///
    /// Returns the updated row and the **new plaintext bearer**, which like the
    /// original is knowable only here. The old bearer stops working the instant
    /// this returns: rotation that left the previous credential valid for a
    /// grace period would be no rotation at all if the reason for rotating is
    /// that it leaked.
    ///
    /// The pairing keeps its id, label, limits and wrapped key material, so the
    /// agent's configuration needs one field changed. That is deliberate: a
    /// rotation expensive enough to put off is a rotation nobody does.
    pub async fn remint_pairing(
        &self,
        account_id: &str,
        pairing_id: &str,
        ttl_days: Option<i64>,
    ) -> EngineResult<(PairingRow, String)> {
        let expires_at = expiry_from_ttl(ttl_days)?;
        let (bearer_token, bearer_token_hash) = generate_pairing_bearer(pairing_id);
        let changed = pairings::remint(
            &self.db,
            pairing_id,
            account_id,
            &bearer_token_hash,
            expires_at.as_deref(),
        )
        .await?;
        if !changed {
            // Covers both "not this account's" and "already revoked", and says
            // neither: a caller who does not own the pairing learns only that
            // there is nothing here to re-mint.
            return Err(EngineError::not_found("pairing not found"));
        }
        let row = pairings::get_by_id(&self.db, pairing_id, account_id)
            .await?
            .ok_or_else(|| EngineError::not_found("pairing not found"))?;
        Ok((row, bearer_token))
    }

    /// Retune a pairing's request ceiling and auto-accept budget. Returns the
    /// updated row; `NotFound` when the pairing isn't this account's.
    pub async fn update_pairing_limits(
        &self,
        account_id: &str,
        pairing_id: &str,
        rate_limit_per_minute: i64,
        auto_accept_hourly_cap: i64,
    ) -> EngineResult<PairingRow> {
        if !(MIN_RATE_LIMIT_PER_MINUTE..=MAX_RATE_LIMIT_PER_MINUTE).contains(&rate_limit_per_minute)
        {
            return Err(EngineError::invalid_input(
                "rate_limit_per_minute must be 1–600",
            ));
        }
        if !(MIN_AUTO_ACCEPT_HOURLY_CAP..=MAX_AUTO_ACCEPT_HOURLY_CAP)
            .contains(&auto_accept_hourly_cap)
        {
            return Err(EngineError::invalid_input(
                "auto_accept_hourly_cap must be 0–2000",
            ));
        }
        let updated = pairings::update_limits(
            &self.db,
            pairing_id,
            account_id,
            rate_limit_per_minute,
            auto_accept_hourly_cap,
        )
        .await?;
        if !updated {
            return Err(EngineError::not_found("pairing not found"));
        }
        pairings::get_by_id(&self.db, pairing_id, account_id)
            .await?
            .ok_or_else(|| EngineError::not_found("pairing not found"))
    }

    /// Revoke a pairing, NULLing its three secrets. `false` if no such pairing
    /// belongs to the account.
    pub async fn revoke_pairing(&self, account_id: &str, pairing_id: &str) -> EngineResult<bool> {
        Ok(pairings::revoke(&self.db, pairing_id, account_id, &now_iso()).await?)
    }
}

#[cfg(test)]
mod expiry_tests {
    use mondview_db::{
        accounts::{self, AccountRow},
        pairings,
        pool::test_pool,
        AccountStatus,
    };

    use crate::input::PairingCreateInput;
    use crate::{Engine, EngineError};

    const ACCOUNT: &str = "ACRN-PAIRING-EXPIRY-1";

    async fn engine() -> Engine {
        let engine = Engine::without_sink(test_pool().await);
        accounts::insert(
            &engine.db,
            &AccountRow {
                account_id: ACCOUNT.into(),
                passphrase_hash: "h".into(),
                kdf_params: "{}".into(),
                status: AccountStatus::Active,
                paid_through_at: None,
                last_login_at: None,
                polar_customer_id: None,
                created_at: "2026-09-03T00:00:00Z".into(),
            },
        )
        .await
        .unwrap();
        engine
    }

    fn input(label: &str, ttl_days: Option<i64>) -> PairingCreateInput {
        PairingCreateInput {
            label: label.into(),
            wrapped_content_key: "w".into(),
            pairing_key: "k".into(),
            ttl_days,
        }
    }

    /// Omitting a TTL keeps the behaviour every existing caller has, so adding
    /// the column cannot expire a pairing nobody asked to expire.
    #[tokio::test]
    async fn a_pairing_without_a_ttl_never_expires() {
        let engine = engine().await;
        let (row, _) = engine
            .create_pairing(ACCOUNT, input("forever", None))
            .await
            .unwrap();
        assert_eq!(row.expires_at, None);
    }

    #[tokio::test]
    async fn a_ttl_becomes_an_absolute_expiry() {
        let engine = engine().await;
        let (row, _) = engine
            .create_pairing(ACCOUNT, input("bounded", Some(90)))
            .await
            .unwrap();
        let at = row.expires_at.expect("an expiry was asked for");
        assert!(at.as_str() > "2026-09-03", "expiry is in the future: {at}");
    }

    /// A ceiling on the TTL is not a security boundary, since `None` still means
    /// never. It catches the unit mistake: 90 meaning minutes, or a year in
    /// hours, which would produce a pairing that outlives its owner's intent
    /// without anyone noticing.
    #[tokio::test]
    async fn an_implausible_ttl_is_refused() {
        let engine = engine().await;
        for ttl in [0, -1, 100_000] {
            assert!(
                matches!(
                    engine
                        .create_pairing(ACCOUNT, input("bad", Some(ttl)))
                        .await,
                    Err(EngineError::InvalidInput(_))
                ),
                "ttl {ttl} should be refused"
            );
        }
    }

    /// The rotation this exists for. Everything that identifies the pairing to
    /// its agent survives; only the credential changes.
    #[tokio::test]
    async fn re_minting_changes_the_bearer_and_keeps_the_pairing() {
        let engine = engine().await;
        let (row, first) = engine
            .create_pairing(ACCOUNT, input("an agent", Some(30)))
            .await
            .unwrap();
        let before = pairings::get_by_id(&engine.db, &row.pairing_id, ACCOUNT)
            .await
            .unwrap()
            .unwrap();

        let (after, second) = engine
            .remint_pairing(ACCOUNT, &row.pairing_id, Some(90))
            .await
            .unwrap();

        assert_ne!(first, second, "the bearer must actually change");
        assert_eq!(after.pairing_id, row.pairing_id);
        assert_eq!(after.label, "an agent");
        assert_eq!(
            after.wrapped_content_key, before.wrapped_content_key,
            "key material survives, so the agent needs one field changed"
        );
        assert_eq!(after.pairing_key, before.pairing_key);
        assert_ne!(
            after.bearer_token_hash, before.bearer_token_hash,
            "the old bearer stops working immediately"
        );
        assert_ne!(after.expires_at, before.expires_at);
    }

    /// Re-minting a revoked pairing would resurrect access the user had
    /// deliberately ended.
    #[tokio::test]
    async fn a_revoked_pairing_cannot_be_re_minted() {
        let engine = engine().await;
        let (row, _) = engine
            .create_pairing(ACCOUNT, input("revoked", None))
            .await
            .unwrap();
        pairings::revoke(&engine.db, &row.pairing_id, ACCOUNT, "2026-09-03T00:00:00Z")
            .await
            .unwrap();

        assert!(matches!(
            engine.remint_pairing(ACCOUNT, &row.pairing_id, None).await,
            Err(EngineError::NotFound(_))
        ));
    }

    /// Another account's pairing is not re-mintable, and the refusal does not
    /// say whether it exists.
    #[tokio::test]
    async fn a_pairing_belonging_to_another_account_cannot_be_re_minted() {
        let engine = engine().await;
        let (row, _) = engine
            .create_pairing(ACCOUNT, input("mine", None))
            .await
            .unwrap();
        assert!(matches!(
            engine
                .remint_pairing("ACRN-SOMEONE-ELSE-0001", &row.pairing_id, None)
                .await,
            Err(EngineError::NotFound(_))
        ));
    }

    /// Rotation can also drop an expiry, which is the escape hatch for someone
    /// who set one and decided against it.
    #[tokio::test]
    async fn re_minting_without_a_ttl_clears_the_expiry() {
        let engine = engine().await;
        let (row, _) = engine
            .create_pairing(ACCOUNT, input("bounded", Some(30)))
            .await
            .unwrap();
        let (after, _) = engine
            .remint_pairing(ACCOUNT, &row.pairing_id, None)
            .await
            .unwrap();
        assert_eq!(after.expires_at, None);
    }
}
