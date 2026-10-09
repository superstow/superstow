//! Cross-domain vault reads — summaries that span notes, proposals and
//! accounts, so no single topic module owns them.

use remstow_db::ProposalStatus;

use crate::error::{EngineError, EngineResult};
use crate::Engine;

/// Routing-visible vault statistics. No decryption — every field is derived
/// from plaintext columns.
///
/// A read model, not a wire shape: adapters name and serialise these fields
/// themselves (the MCP tool emits `total_notes`, `last_modified_at`, …).
#[derive(Debug, Clone)]
pub struct VaultSummary {
    /// Live (non-deleted) notes.
    pub total_notes: usize,
    pub pending_proposals: usize,
    /// Most recent `updated_at` across live notes; `None` for an empty vault.
    pub last_modified_at: Option<String>,
    pub vault_created_at: String,
}

impl Engine {
    /// Summarise the vault so a caller (today an agent tool) can adapt to its
    /// size and freshness.
    ///
    /// A missing account is `NotFound`.
    pub async fn vault_summary(&self, account_id: &str) -> EngineResult<VaultSummary> {
        let account = self
            .get_account(account_id)
            .await?
            .ok_or_else(|| EngineError::not_found("account not found"))?;

        let live = self.list_notes(account_id, false).await?;
        let last_modified_at = live.iter().map(|n| n.updated_at.clone()).max();
        let total_notes = live.len();

        let pending_proposals = self
            .list_proposals(account_id, Some(ProposalStatus::Pending))
            .await?
            .len();

        Ok(VaultSummary {
            total_notes,
            pending_proposals,
            last_modified_at,
            vault_created_at: account.created_at,
        })
    }
}
