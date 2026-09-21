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

use remstow_core::{ad_for_embedding, decrypt_envelope, encrypt_envelope};

const MODEL_VERSION: &str = "bge-small-en-v1.5";

#[derive(Debug, Error)]
pub enum EmbedError {
    #[error("model error: {0}")]
    Model(String),
    #[error("crypto error: {0}")]
    Crypto(String),
    #[error("encoding error: {0}")]
    Encoding(String),
}

/// A computed embedding, encrypted and ready to persist.
///
/// Carries no timestamps and no account id: the engine stamps the former and
/// already knows the latter from the caller's scope.
#[derive(Debug, Clone)]
pub struct SealedEmbedding {
    pub note_id: String,
    pub model_version: String,
    pub vector_ciphertext: String,
    pub associated_data: String,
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

    /// Encrypt a computed vector under the account content key, ready to persist.
    ///
    /// This crate owns `MODEL_VERSION`, which determines the associated data, so
    /// it owns the sealing — but not the storing. The caller holds the key and
    /// hands the result to the engine, the same shape every other write in the
    /// system takes: the adapter seals, the engine persists pre-sealed material.
    ///
    /// Pure in the inputs that matter (no model, no database), so unlike
    /// [`EmbeddingWorker::embed`] this is directly testable.
    pub fn seal(
        vector: &[f32],
        content_key: &[u8; 32],
        note_id: &str,
    ) -> Result<SealedEmbedding, EmbedError> {
        let bytes = encode_f32(vector);
        let ad = ad_for_embedding(note_id, MODEL_VERSION);
        let vector_ciphertext = encrypt_envelope(&bytes, content_key, &ad)
            .map_err(|e| EmbedError::Crypto(format!("{e:?}")))?;
        Ok(SealedEmbedding {
            note_id: note_id.to_string(),
            model_version: MODEL_VERSION.to_string(),
            vector_ciphertext,
            associated_data: STANDARD.encode(&ad),
        })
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
    // `as_chunks` hands back `[u8; 4]` arrays, so there is no fallible slice
    // conversion left to unwrap. A leftover tail means the bytes were not a
    // whole number of f32s, and that is a refusal rather than a truncation.
    let (chunks, rest) = bytes.as_chunks::<4>();
    if !rest.is_empty() {
        return None;
    }
    Some(chunks.iter().map(|c| f32::from_le_bytes(*c)).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Sealing used to be welded to model inference, so nothing about it could
    /// be tested without loading BGE. Splitting the storage out made it a pure
    /// function of `(vector, key, note_id)`.
    #[test]
    fn seal_round_trips_through_decrypt_vector() {
        let vector = vec![0.5f32, -0.25, 1.0, 0.0];
        let key = [0x42u8; 32];
        let note_id = "note-abc";

        let sealed = EmbeddingWorker::seal(&vector, &key, note_id).unwrap();
        assert_eq!(sealed.note_id, note_id);
        assert_eq!(sealed.model_version, MODEL_VERSION);

        let out = EmbeddingWorker::decrypt_vector(&sealed.vector_ciphertext, &key, note_id)
            .expect("sealed vector must decrypt under the same key and note id");
        for (a, b) in vector.iter().zip(&out) {
            assert!((a - b).abs() < 1e-7);
        }
    }

    /// The associated data binds the ciphertext to its note, so a vector sealed
    /// for one note must not open under another's envelope.
    #[test]
    fn a_sealed_vector_is_bound_to_its_note() {
        let key = [0x42u8; 32];
        let sealed = EmbeddingWorker::seal(&[1.0f32, 2.0], &key, "note-abc").unwrap();
        assert!(
            EmbeddingWorker::decrypt_vector(&sealed.vector_ciphertext, &key, "note-xyz").is_none()
        );
        assert!(
            EmbeddingWorker::decrypt_vector(&sealed.vector_ciphertext, &[0x43u8; 32], "note-abc")
                .is_none(),
            "and not under a different content key"
        );
    }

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
