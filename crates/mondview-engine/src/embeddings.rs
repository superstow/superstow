//! Embedding reads.
//!
//! The engine only ever moves embedding **rows**; the vectors are ciphertext and
//! are decrypted by the caller that holds the content key (the MCP adapter). The
//! similarity ranking that consumes those plaintext vectors therefore stays in
//! the adapter too — see the crate docs on the ciphertext-shaped boundary.

use mondview_db::{
    embedding_jobs,
    embeddings::{self, EmbeddingRow},
    notes,
};

use crate::error::EngineResult;
use crate::Engine;

impl Engine {
    /// The embedding for one note, or `None`.
    ///
    /// The underlying db read takes no `account_id` (embeddings are keyed by
    /// note id alone), so ownership is enforced here: a note that doesn't belong
    /// to the account reads as `None` rather than leaking a neighbour's vector.
    /// Costs one extra lookup — worth it to keep the scoping hole out of the
    /// seam.
    pub async fn get_note_embedding(
        &self,
        account_id: &str,
        note_id: &str,
    ) -> EngineResult<Option<EmbeddingRow>> {
        if notes::get_by_id(&self.db, note_id, account_id)
            .await?
            .is_none()
        {
            return Ok(None);
        }
        Ok(embeddings::get_for_note(&self.db, note_id).await?)
    }

    /// Every embedding for the account.
    pub async fn list_embeddings(&self, account_id: &str) -> EngineResult<Vec<EmbeddingRow>> {
        Ok(embeddings::list_for_account(&self.db, account_id).await?)
    }

    /// Indexing progress: `(queued, indexed)`.
    pub async fn embeddings_status(&self, account_id: &str) -> EngineResult<(i64, i64)> {
        let queued = embedding_jobs::count_pending(&self.db, account_id).await?;
        let indexed = embedding_jobs::count_indexed(&self.db, account_id).await?;
        Ok((queued, indexed))
    }

    /// How many embedding jobs are still queued for the account.
    ///
    /// Deliberately separate from [`Engine::embeddings_status`]: that pairs the
    /// queue depth with the *jobs* table's indexed count, while a caller pairing
    /// it with [`Engine::count_embeddings`] is asking about the *embeddings*
    /// table. The two "indexed" counts are different measurements and disagree,
    /// so this exists to let a caller take the queue depth alone rather than
    /// pick up the wrong companion.
    pub async fn count_queued_embedding_jobs(&self, account_id: &str) -> EngineResult<i64> {
        Ok(embedding_jobs::count_pending(&self.db, account_id).await?)
    }

    /// How many embeddings exist for the account.
    pub async fn count_embeddings(&self, account_id: &str) -> EngineResult<i64> {
        Ok(embeddings::count(&self.db, account_id).await?)
    }
}
