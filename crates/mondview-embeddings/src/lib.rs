//! In-process BGE-small-en-v1.5 embedding worker.
//!
//! Plaintext is in-process memory only — never written to disk.
//! Stored vectors are always encrypted under the account content key before insert.

#![forbid(unsafe_code)]

use std::path::Path;
use std::sync::Arc;

use base64::{engine::general_purpose::STANDARD, Engine};
use fastembed::{EmbeddingModel, InitOptions, TextEmbedding};
use thiserror::Error;
use time::{format_description::well_known::Rfc3339, OffsetDateTime};

use mondview_core::{ad_for_embedding, decrypt_envelope, encrypt_envelope};
use mondview_db::{embedding_jobs, embeddings::EmbeddingRow, DbPool};

const MODEL_VERSION: &str = "bge-small-en-v1.5";

#[derive(Debug, Error)]
pub enum EmbedError {
    #[error("model error: {0}")]
    Model(String),
    #[error("crypto error: {0}")]
    Crypto(String),
    #[error("db error: {0}")]
    Db(#[from] mondview_db::DbError),
    #[error("encoding error: {0}")]
    Encoding(String),
}

pub struct EmbeddingWorker {
    model: tokio::sync::Mutex<TextEmbedding>,
}

impl EmbeddingWorker {
    /// Load BGE-small-en-v1.5 model, downloading to `cache_dir` if needed.
    pub fn try_new(cache_dir: Option<&Path>) -> Result<Arc<Self>, EmbedError> {
        let opts = if let Some(dir) = cache_dir {
            InitOptions::new(EmbeddingModel::BGESmallENV15).with_cache_dir(dir.to_path_buf())
        } else {
            InitOptions::new(EmbeddingModel::BGESmallENV15)
        };
        let model = TextEmbedding::try_new(opts).map_err(|e| EmbedError::Model(e.to_string()))?;
        Ok(Arc::new(Self {
            model: tokio::sync::Mutex::new(model),
        }))
    }

    /// Embed a single text string → 384-dim float32 vector.
    pub async fn embed(&self, text: &str) -> Result<Vec<f32>, EmbedError> {
        let model = self.model.lock().await;
        let mut results = model
            .embed(vec![text], None)
            .map_err(|e| EmbedError::Model(e.to_string()))?;
        results
            .pop()
            .ok_or_else(|| EmbedError::Model("empty embedding result".into()))
    }

    /// Compute embedding for `text`, encrypt it under `content_key`, and upsert into DB.
    /// Also marks any pending embedding_job for this note as done.
    pub async fn embed_and_store(
        &self,
        db: &DbPool,
        account_id: &str,
        note_id: &str,
        text: &str,
        content_key: &[u8; 32],
    ) -> Result<Vec<f32>, EmbedError> {
        let vector = self.embed(text).await?;
        let bytes = encode_f32(&vector);
        let ad = ad_for_embedding(note_id, MODEL_VERSION);
        let ciphertext = encrypt_envelope(&bytes, content_key, &ad)
            .map_err(|e| EmbedError::Crypto(format!("{e:?}")))?;

        let now = OffsetDateTime::now_utc()
            .format(&Rfc3339)
            .unwrap_or_default();

        let row = EmbeddingRow {
            note_id: note_id.to_string(),
            account_id: account_id.to_string(),
            model_version: MODEL_VERSION.to_string(),
            vector_ciphertext: ciphertext,
            associated_data: STANDARD.encode(&ad),
            created_at: now.clone(),
            updated_at: now.clone(),
        };
        mondview_db::embeddings::upsert(db, &row).await?;
        let _ = embedding_jobs::mark_done(db, note_id, &now).await;
        Ok(vector)
    }

    /// Compute cosine similarity in [−1, 1].
    pub fn cosine_similarity(a: &[f32], b: &[f32]) -> f32 {
        let dot: f32 = a.iter().zip(b).map(|(x, y)| x * y).sum();
        let mag_a: f32 = a.iter().map(|x| x * x).sum::<f32>().sqrt();
        let mag_b: f32 = b.iter().map(|x| x * x).sum::<f32>().sqrt();
        if mag_a == 0.0 || mag_b == 0.0 {
            return 0.0;
        }
        (dot / (mag_a * mag_b)).clamp(-1.0, 1.0)
    }

    /// Load a decrypted note embedding from DB. Returns None if not stored yet.
    pub fn decrypt_vector(
        vector_ciphertext: &str,
        content_key: &[u8; 32],
        note_id: &str,
    ) -> Option<Vec<f32>> {
        let ad = ad_for_embedding(note_id, MODEL_VERSION);
        let bytes = decrypt_envelope(vector_ciphertext, content_key, &ad).ok()?;
        decode_f32(&bytes)
    }
}

fn encode_f32(v: &[f32]) -> Vec<u8> {
    v.iter().flat_map(|f| f.to_le_bytes()).collect()
}

fn decode_f32(bytes: &[u8]) -> Option<Vec<f32>> {
    if bytes.len() % 4 != 0 {
        return None;
    }
    Some(
        bytes
            .chunks_exact(4)
            .map(|c| f32::from_le_bytes(c.try_into().unwrap()))
            .collect(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encode_decode_roundtrip() {
        let v = vec![1.0f32, -0.5, 0.25, std::f32::consts::PI];
        let bytes = encode_f32(&v);
        let out = decode_f32(&bytes).unwrap();
        for (a, b) in v.iter().zip(&out) {
            assert!((a - b).abs() < 1e-7);
        }
    }

    #[test]
    fn cosine_parallel_vectors() {
        let a = vec![1.0f32, 0.0, 0.0];
        assert!((EmbeddingWorker::cosine_similarity(&a, &a) - 1.0).abs() < 1e-6);
    }

    #[test]
    fn cosine_orthogonal_vectors() {
        let a = vec![1.0f32, 0.0];
        let b = vec![0.0f32, 1.0];
        assert!(EmbeddingWorker::cosine_similarity(&a, &b).abs() < 1e-6);
    }
}
