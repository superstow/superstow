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

use mondview_db::pairings::{self, PairingRow};

use crate::error::EngineResult;
use crate::Engine;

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
}
