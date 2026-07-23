//! Embedding reads, and the one write.
//!
//! The engine only ever moves embedding **rows**; the vectors are ciphertext and
//! are decrypted by the caller that holds the content key (the MCP adapter). The
//! similarity ranking that consumes those plaintext vectors therefore stays in
//! the adapter too — see the crate docs on the ciphertext-shaped boundary.

use mondview_db::{
    embedding_jobs,
    embeddings::{self, EmbeddingRow},
    notes, DbError,
};

use crate::error::{EngineError, EngineResult};
use crate::input::EmbeddingStoreInput;
use crate::{now_iso, Engine};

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

    /// How many embeddings exist for the account.
    pub async fn count_embeddings(&self, account_id: &str) -> EngineResult<i64> {
        Ok(embeddings::count(&self.db, account_id).await?)
    }

    /// Persist a sealed embedding and retire its indexing job, in one
    /// transaction.
    ///
    /// The two writes belong together: an embedding stored while its job stays
    /// `pending` makes the vault look permanently mid-index, because the queue
    /// depth never returns to zero. They were previously separate statements
    /// with the second's error discarded, so any failure between them left
    /// exactly that state.
    ///
    /// The engine persists but never computes or encrypts: the vector arrives
    /// already sealed by the caller that holds the content key.
    pub async fn store_embedding(
        &self,
        account_id: &str,
        input: EmbeddingStoreInput,
    ) -> EngineResult<()> {
        // The embeddings table is keyed by note id alone, so without this an
        // upsert could land on another account's row.
        if notes::get_by_id(&self.db, &input.note_id, account_id)
            .await?
            .is_none()
        {
            return Err(EngineError::not_found("note not found"));
        }

        let now = now_iso();
        let mut tx = self.begin().await?;
        embeddings::upsert(
            &mut *tx,
            &EmbeddingRow {
                note_id: input.note_id.clone(),
                account_id: account_id.to_string(),
                model_version: input.model_version,
                vector_ciphertext: input.vector_ciphertext,
                associated_data: input.associated_data,
                created_at: now.clone(),
                updated_at: now.clone(),
            },
        )
        .await?;
        embedding_jobs::mark_done(&mut *tx, &input.note_id, account_id, &now).await?;
        tx.commit().await.map_err(DbError::from)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use mondview_db::{
        accounts::{self, AccountRow},
        notes::NoteRow,
        pool::test_pool,
        AccountStatus, NoteType,
    };

    const ACCOUNT: &str = "ACRN-EMBED-TEST-0001";
    const OTHER: &str = "ACRN-EMBED-OTHER-0001";
    const NOW: &str = "2026-07-23T10:00:00Z";
    const NOTE: &str = "note-embed-1";

    async fn fixture() -> Engine {
        let engine = Engine::without_sink(test_pool().await);
        for id in [ACCOUNT, OTHER] {
            accounts::insert(
                &engine.db,
                &AccountRow {
                    account_id: id.into(),
                    passphrase_hash: "h".into(),
                    kdf_params: "{}".into(),
                    status: AccountStatus::Active,
                    paid_through_at: None,
                    last_login_at: None,
                    polar_customer_id: None,
                    created_at: NOW.into(),
                },
            )
            .await
            .unwrap();
        }
        notes::insert(
            &engine.db,
            &NoteRow {
                note_id: NOTE.into(),
                account_id: ACCOUNT.into(),
                note_type: NoteType::capture(),
                title_ciphertext: String::new(),
                path: Some("captures/x".into()),
                frontmatter: "{}".into(),
                structure: None,
                created_at: NOW.into(),
                updated_at: NOW.into(),
                deleted_at: None,
                origin_pairing_id: None,
                origin_model: None,
                origin_prompt_hint: None,
                origin_session_id: None,
            },
        )
        .await
        .unwrap();
        engine
    }

    fn input() -> EmbeddingStoreInput {
        EmbeddingStoreInput {
            note_id: NOTE.into(),
            model_version: "test-v1".into(),
            vector_ciphertext: "sealed".into(),
            associated_data: "ad".into(),
        }
    }

    /// The write and the job retirement must land together. Previously they were
    /// two statements with the second's error dropped, which could leave the
    /// queue permanently non-empty for an already-indexed note.
    #[tokio::test]
    async fn storing_an_embedding_also_retires_its_job() {
        let engine = fixture().await;
        embedding_jobs::insert(&engine.db, ACCOUNT, NOTE, "job-1", NOW)
            .await
            .unwrap();
        assert_eq!(engine.count_queued(ACCOUNT).await, 1);

        engine.store_embedding(ACCOUNT, input()).await.unwrap();

        assert!(engine
            .get_note_embedding(ACCOUNT, NOTE)
            .await
            .unwrap()
            .is_some());
        assert_eq!(
            engine.count_queued(ACCOUNT).await,
            0,
            "the job must not stay pending once the vector is stored"
        );
    }

    #[tokio::test]
    async fn an_embedding_cannot_be_stored_against_another_account() {
        let engine = fixture().await;
        // OTHER does not own NOTE.
        let err = engine.store_embedding(OTHER, input()).await.unwrap_err();
        assert!(
            matches!(err, EngineError::NotFound(_)),
            "expected NotFound, got {err:?}"
        );
        assert!(
            engine
                .get_note_embedding(ACCOUNT, NOTE)
                .await
                .unwrap()
                .is_none(),
            "nothing may be written when the scope check fails"
        );
    }

    impl Engine {
        async fn count_queued(&self, account_id: &str) -> i64 {
            embedding_jobs::count_pending(&self.db, account_id)
                .await
                .unwrap()
        }
    }
}
