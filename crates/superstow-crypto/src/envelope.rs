use base64::{engine::general_purpose::STANDARD, Engine as _};
use chacha20poly1305::{
    aead::{Aead, KeyInit, Payload},
    XChaCha20Poly1305,
};
use rand::RngCore;
use subtle::ConstantTimeEq;
use thiserror::Error;

const VERSION: u8 = 0x01;
const NONCE_LENGTH: usize = 24;
const HEADER_LENGTH: usize = 1 + NONCE_LENGTH + 2; // version + nonce + ad_len (2B BE)
const MAX_AD_LENGTH: usize = 0xffff;

#[derive(Debug, Error)]
pub enum EnvelopeError {
    #[error("unsupported envelope version {0}")]
    BadVersion(u8),
    #[error("associated-data mismatch")]
    AdMismatch,
    #[error("authenticated decryption failed")]
    DecryptionFailed,
    #[error("malformed envelope: {0}")]
    Malformed(&'static str),
    #[error("associated data too long: {0} bytes (max {MAX_AD_LENGTH})")]
    AdTooLong(usize),
}

/// Encrypt `plaintext` under `key` with the given associated data.
///
/// Returns a base64-standard (with padding) encoded envelope, matching
/// the JavaScript `btoa`-based output from the TypeScript reference.
///
/// # Errors
/// Returns `EnvelopeError::AdTooLong` if `ad.len() > 65535`.
pub fn encrypt_envelope(
    plaintext: &[u8],
    key: &[u8; 32],
    ad: &[u8],
) -> Result<String, EnvelopeError> {
    let mut nonce = [0u8; NONCE_LENGTH];
    rand::thread_rng().fill_bytes(&mut nonce);
    encrypt_envelope_inner(plaintext, key, ad, &nonce)
}

/// Deterministic variant for tests — caller supplies the nonce.
///
/// This function is only available in test builds. Production code must
/// use [`encrypt_envelope`] so the nonce is always freshly random.
#[cfg(test)]
pub fn encrypt_envelope_with_nonce(
    plaintext: &[u8],
    key: &[u8; 32],
    ad: &[u8],
    nonce: &[u8; NONCE_LENGTH],
) -> Result<String, EnvelopeError> {
    encrypt_envelope_inner(plaintext, key, ad, nonce)
}

fn encrypt_envelope_inner(
    plaintext: &[u8],
    key: &[u8; 32],
    ad: &[u8],
    nonce: &[u8; NONCE_LENGTH],
) -> Result<String, EnvelopeError> {
    let ad_len = u16::try_from(ad.len()).map_err(|_| EnvelopeError::AdTooLong(ad.len()))?;

    let cipher = XChaCha20Poly1305::new(key.into());
    // XChaCha20Poly1305::encrypt is infallible for in-memory buffers; the
    // only failure mode in the aead API is a nonce reuse guard that this
    // implementation does not enable.
    let ciphertext = cipher
        .encrypt(
            nonce.into(),
            Payload {
                msg: plaintext,
                aad: ad,
            },
        )
        .expect("XChaCha20Poly1305 encrypt is infallible for in-memory buffers");

    let mut envelope = Vec::with_capacity(HEADER_LENGTH + ad.len() + ciphertext.len());
    envelope.push(VERSION);
    envelope.extend_from_slice(nonce);
    envelope.push((ad_len >> 8) as u8);
    envelope.push((ad_len & 0xff) as u8);
    envelope.extend_from_slice(ad);
    envelope.extend_from_slice(&ciphertext);

    Ok(STANDARD.encode(&envelope))
}

/// Decrypt a base64-standard encoded envelope under `key`.
///
/// `expected_ad` must match the AD bound at encryption time exactly.
/// Any mismatch is returned as `AdMismatch` after a constant-time
/// comparison — before any cipher work is attempted.
///
/// # Errors
/// - `Malformed` — not valid base64, or byte layout is inconsistent
/// - `BadVersion` — version byte is not `0x01`
/// - `AdMismatch` — `expected_ad` does not match the bound AD
/// - `DecryptionFailed` — Poly1305 authentication failed (wrong key or
///   tampered ciphertext)
pub fn decrypt_envelope(
    envelope_b64: &str,
    key: &[u8; 32],
    expected_ad: &[u8],
) -> Result<Vec<u8>, EnvelopeError> {
    let bytes = STANDARD
        .decode(envelope_b64)
        .map_err(|_| EnvelopeError::Malformed("not valid base64"))?;

    if bytes.len() < HEADER_LENGTH {
        return Err(EnvelopeError::Malformed("too short for header"));
    }

    let version = bytes[0];
    if version != VERSION {
        return Err(EnvelopeError::BadVersion(version));
    }

    // Safe: length check above guarantees bytes[1..1+NONCE_LENGTH] exists.
    let mut nonce = [0u8; NONCE_LENGTH];
    nonce.copy_from_slice(&bytes[1..1 + NONCE_LENGTH]);

    let ad_len = (bytes[HEADER_LENGTH - 2] as usize) << 8 | bytes[HEADER_LENGTH - 1] as usize;
    let ad_end = HEADER_LENGTH + ad_len;
    if bytes.len() < ad_end {
        return Err(EnvelopeError::Malformed("shorter than declared ad length"));
    }

    let ad = &bytes[HEADER_LENGTH..ad_end];

    // Constant-time AD check — runs before any cipher work.
    if ad.ct_eq(expected_ad).unwrap_u8() == 0 {
        return Err(EnvelopeError::AdMismatch);
    }

    let ciphertext = &bytes[ad_end..];
    XChaCha20Poly1305::new(key.into())
        .decrypt(
            &nonce.into(),
            Payload {
                msg: ciphertext,
                aad: ad,
            },
        )
        .map_err(|_| EnvelopeError::DecryptionFailed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ad::{ad_for_proposal, ad_for_snapshot};

    fn test_key() -> [u8; 32] {
        let mut k = [0u8; 32];
        for (i, b) in k.iter_mut().enumerate() {
            *b = i as u8;
        }
        k
    }

    #[test]
    fn round_trip() {
        let key = test_key();
        let ad = b"test-ad";
        let plaintext = b"hello world";
        let envelope = encrypt_envelope(plaintext, &key, ad).unwrap();
        let recovered = decrypt_envelope(&envelope, &key, ad).unwrap();
        assert_eq!(recovered, plaintext);
    }

    #[test]
    fn wrong_key_fails() {
        let key = test_key();
        let mut bad_key = test_key();
        bad_key[0] ^= 0xff;
        let ad = b"test-ad";
        let envelope = encrypt_envelope(b"secret", &key, ad).unwrap();
        assert!(matches!(
            decrypt_envelope(&envelope, &bad_key, ad),
            Err(EnvelopeError::DecryptionFailed)
        ));
    }

    #[test]
    fn ad_tamper_rejected() {
        let key = test_key();
        let envelope = encrypt_envelope(b"secret", &key, b"real-ad").unwrap();
        assert!(matches!(
            decrypt_envelope(&envelope, &key, b"fake-ad"),
            Err(EnvelopeError::AdMismatch)
        ));
    }

    #[test]
    fn version_mismatch_detected() {
        let key = test_key();
        let ad = b"ad";
        let b64 = encrypt_envelope(b"msg", &key, ad).unwrap();
        let mut bytes = STANDARD.decode(&b64).unwrap();
        bytes[0] = 0x02;
        let bad_b64 = STANDARD.encode(&bytes);
        assert!(matches!(
            decrypt_envelope(&bad_b64, &key, ad),
            Err(EnvelopeError::BadVersion(2))
        ));
    }

    #[test]
    fn truncated_ciphertext_fails() {
        let key = test_key();
        let ad = b"ad";
        let b64 = encrypt_envelope(b"hello", &key, ad).unwrap();
        let mut bytes = STANDARD.decode(&b64).unwrap();
        // Drop the last 8 bytes, truncating into the Poly1305 tag.
        bytes.truncate(bytes.len() - 8);
        let truncated_b64 = STANDARD.encode(&bytes);
        assert!(matches!(
            decrypt_envelope(&truncated_b64, &key, ad),
            Err(EnvelopeError::DecryptionFailed)
        ));
    }

    #[test]
    fn oversized_ad_len_field_rejected() {
        let key = test_key();
        let ad = b"ad";
        let b64 = encrypt_envelope(b"msg", &key, ad).unwrap();
        let mut bytes = STANDARD.decode(&b64).unwrap();
        // Set ad_len to 0xffff — far larger than the actual ad bytes present.
        bytes[25] = 0xff;
        bytes[26] = 0xff;
        let bad_b64 = STANDARD.encode(&bytes);
        assert!(matches!(
            decrypt_envelope(&bad_b64, &key, ad),
            Err(EnvelopeError::Malformed(_))
        ));
    }

    #[test]
    fn cross_type_ad_replay_rejected() {
        // A snapshot envelope must not decrypt when the caller supplies
        // a proposal AD, even if both bind the same raw ID string.
        let key = test_key();
        let snap_ad = ad_for_snapshot("note-001", "snap-001");
        let prop_ad = ad_for_proposal("note-001", "snap-001");
        let envelope = encrypt_envelope(b"secret", &key, &snap_ad).unwrap();
        assert!(matches!(
            decrypt_envelope(&envelope, &key, &prop_ad),
            Err(EnvelopeError::AdMismatch)
        ));
    }

    #[test]
    fn deterministic_nonce_produces_consistent_output() {
        let key = test_key();
        let ad = b"ad";
        let nonce = [0u8; NONCE_LENGTH];
        let a = encrypt_envelope_with_nonce(b"msg", &key, ad, &nonce).unwrap();
        let b = encrypt_envelope_with_nonce(b"msg", &key, ad, &nonce).unwrap();
        assert_eq!(a, b);
    }

    /// Cross-language parity (Noble → Rust): an envelope produced by
    /// `@noble/ciphers` with a fixed key, nonce, and AD must decrypt
    /// correctly in Rust.
    ///
    /// Vector generated with:
    ///   key = 0x00..0x1f, nonce = 0xab×24,
    ///   ad  = the literal bytes `note-001snap-001\x01` (the retired
    ///         unprefixed snapshot AD; this pins the envelope, not a builder),
    ///   plaintext = "hello parity"
    #[test]
    fn cross_language_parity_noble_to_rust() {
        let mut key = [0u8; 32];
        for (i, b) in key.iter_mut().enumerate() {
            *b = i as u8;
        }
        let ad = b"note-001snap-001\x01";
        let envelope_b64 = "Aaurq6urq6urq6urq6urq6urq6urq6urqwARbm90ZS0wMDFzbmFwLTAwMQEUQV/yI4egUEk+3S23dyEswospnQhqlFy8lNMC";
        let plaintext = decrypt_envelope(envelope_b64, &key, ad).unwrap();
        assert_eq!(plaintext, b"hello parity");
    }

    /// Cross-language parity (Rust → Noble): Rust must produce the same
    /// base64 that Noble would for the same inputs, proving the wire format
    /// is byte-identical in both directions.
    #[test]
    fn cross_language_parity_rust_to_noble() {
        let mut key = [0u8; 32];
        for (i, b) in key.iter_mut().enumerate() {
            *b = i as u8;
        }
        let ad = b"note-001snap-001\x01";
        let nonce = [0xabu8; NONCE_LENGTH];
        let produced = encrypt_envelope_with_nonce(b"hello parity", &key, ad, &nonce).unwrap();
        assert_eq!(
            produced,
            "Aaurq6urq6urq6urq6urq6urq6urq6urqwARbm90ZS0wMDFzbmFwLTAwMQEUQV/yI4egUEk+3S23dyEswospnQhqlFy8lNMC"
        );
    }

    #[test]
    fn envelope_layout_matches_spec() {
        let key = test_key();
        let ad = b"layout-test";
        let nonce = [0xabu8; NONCE_LENGTH];
        let b64 = encrypt_envelope_with_nonce(b"plain", &key, ad, &nonce).unwrap();
        let bytes = STANDARD.decode(&b64).unwrap();

        assert_eq!(bytes[0], VERSION);
        assert_eq!(&bytes[1..1 + NONCE_LENGTH], &nonce);
        let decoded_len =
            (bytes[1 + NONCE_LENGTH] as usize) << 8 | bytes[1 + NONCE_LENGTH + 1] as usize;
        assert_eq!(decoded_len, ad.len());
        assert_eq!(&bytes[HEADER_LENGTH..HEADER_LENGTH + ad.len()], ad);
    }

    #[test]
    fn ad_too_long_returns_error() {
        let key = test_key();
        let huge_ad = vec![0u8; 0x10000]; // 65536 bytes — one over the limit
        assert!(matches!(
            encrypt_envelope(b"msg", &key, &huge_ad),
            Err(EnvelopeError::AdTooLong(65536))
        ));
    }
}
