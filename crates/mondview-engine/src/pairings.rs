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

        let pairing_id = new_pairing_id();
        let (bearer_token, bearer_token_hash) = generate_pairing_bearer(&pairing_id);

        pairings::insert(
            &self.db,
            &PairingRow {
                pairing_id: pairing_id.clone(),
                account_id: account_id.to_string(),
                label: input.label,
                wrapped_content_key: Some(input.wrapped_content_key),
                pairing_key: Some(input.pairing_key),
                bearer_token_hash: Some(bearer_token_hash),
                created_at: now_iso(),
                last_used_at: None,
                revoked_at: None,
                rate_limit_per_minute: None,
                auto_accept_hourly_cap: None,
            },
        )
        .await?;

        let row = pairings::get_by_id(&self.db, &pairing_id, account_id)
            .await?
            .ok_or_else(|| EngineError::not_found("pairing not found after insert"))?;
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
