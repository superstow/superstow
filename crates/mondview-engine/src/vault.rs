//! Cross-domain vault reads — summaries that span notes, proposals, accounts
//! and embeddings, so no single topic module owns them.

use mondview_db::{embedding_jobs, ProposalStatus};

use crate::error::{EngineError, EngineResult};
use crate::Engine;

/// Whether the embedding index is keeping up for an account.
///
/// Derived, not stored: queued work outstanding means it is catching up;
/// otherwise having any vectors at all means it is current; neither means the
/// feature is not producing vectors for this account.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EmbeddingStatus {
    CatchingUp,
    Current,
    Unavailable,
}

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
    pub embedding_status: EmbeddingStatus,
    pub vault_created_at: String,
}

impl Engine {
    /// Summarise the vault so a caller (today an agent tool) can adapt to its
    /// size and freshness.
    ///
    /// A missing account is `NotFound`. Embedding-count failures **propagate**
    /// rather than degrading to `Unavailable` — reporting "no vectors" for what
    /// is really a database fault would be a lie the caller can't detect.
    ///
    /// Note `indexed` counts the embeddings table, NOT `embedding_jobs`'
    /// indexed counter — the two disagree, and this is the definition the vault
    /// summary has always used. (The server's separate indexing-status endpoint
    /// uses the jobs counters; see [`Engine::embeddings_status`].)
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

        let indexed = self.count_embeddings(account_id).await?;
        let queued = embedding_jobs::count_pending(&self.db, account_id).await?;
        let embedding_status = if queued > 0 {
            EmbeddingStatus::CatchingUp
        } else if indexed > 0 {
            EmbeddingStatus::Current
        } else {
            EmbeddingStatus::Unavailable
        };

        Ok(VaultSummary {
            total_notes,
            pending_proposals,
            last_modified_at,
            embedding_status,
            vault_created_at: account.created_at,
        })
    }
}
