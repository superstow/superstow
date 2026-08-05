//! Argon2id key derivation and passphrase-hash verification.
//!
//! Two derivations from the user's passphrase, distinguished by Argon2id's
//! `secret` parameter (RFC 9106 §3.1) so the value the server sees can never
//! be used as the content key:
//!   - the 32 byte **content key** (wraps/unwraps vault content), and
//!   - the **passphrase hash** (sent to authenticate).
//!
//! Derived key material is returned wrapped in [`Zeroizing`] so the bytes are
//! scrubbed from memory when the caller drops them.
//!
//! This must stay byte-identical to the TypeScript reference in
//! `apps/web/src/lib/crypto/kdf.ts` (which drives `hash-wasm`). The
//! `argon2id_parity_with_hash_wasm` test pins that contract against vectors
//! generated from the actual `hash-wasm` build.

use argon2::{Algorithm, Argon2, Params, Version};
use subtle::ConstantTimeEq;
use zeroize::Zeroizing;

/// Domain-separation secret for the content key. Must match `kdf.ts` exactly.
/// Argon2id domain separator for the key-encryption key.
///
/// The bytes still read `content-key` and **must not be changed**. They are a
/// frozen part of the contract: the parity vectors below were generated from the
/// web app's own `hash-wasm` Argon2id, so they prove two independent
/// implementations agree. Regenerating them from this crate to match a prettier
/// separator would replace that proof with a tautology.
///
/// What the derivation *produces* changed — it is now the KEK, and the content
/// key is random and stored wrapped under it — but a domain separator's job is
/// to be distinct and stable, not descriptive.
pub const SECRET_CONTENT_KEY: &[u8] = b"mondview:content-key:v1";
/// Domain-separation secret for the passphrase hash. Must match `kdf.ts`.
pub const SECRET_PASSPHRASE_HASH: &[u8] = b"mondview:passphrase-hash:v1";

/// Derived output length in bytes (32 = a 256 bit content key).
pub const OUTPUT_LENGTH_BYTES: usize = 32;

#[derive(Debug, thiserror::Error)]
pub enum KdfError {
    #[error("invalid argon2 parameters: {0}")]
    Params(String),
    #[error("argon2 hashing failed: {0}")]
    Hash(String),
}

/// Raw Argon2id derivation, mirroring `hash-wasm`'s
/// `argon2id({ password, salt, secret, parallelism: p, iterations: t,
/// memorySize: m, hashLength: 32 })`.
///
/// `m_kib` is memory cost in KiB, `t` the iteration count, `p` the degree of
/// parallelism. Version is fixed to 0x13 (19), matching `KdfParams.v`.
pub fn argon2id_raw(
    password: &[u8],
    salt: &[u8],
    secret: &[u8],
    t: u32,
    m_kib: u32,
    p: u32,
) -> Result<Zeroizing<[u8; OUTPUT_LENGTH_BYTES]>, KdfError> {
    let params = Params::new(m_kib, t, p, Some(OUTPUT_LENGTH_BYTES))
        .map_err(|e| KdfError::Params(e.to_string()))?;
    let argon = Argon2::new_with_secret(secret, Algorithm::Argon2id, Version::V0x13, params)
        .map_err(|e| KdfError::Params(e.to_string()))?;
    // Zeroized on drop so derived key material doesn't linger in memory.
    let mut out = Zeroizing::new([0u8; OUTPUT_LENGTH_BYTES]);
    argon
        .hash_password_into(password, salt, &mut out[..])
        .map_err(|e| KdfError::Hash(e.to_string()))?;
    Ok(out)
}

/// Derive the 32 byte content key from a passphrase + KDF params.
/// Derives the **key-encryption key**, not the content key.
///
/// The content key is random and lives wrapped under this; see
/// `ad_for_key_wrap`. The name matters: while this returned the key that
/// encrypted notes directly, changing a passphrase meant re-encrypting the whole
/// vault, and nothing could.
///
/// Equivalent to `deriveKek` in `kdf.ts`. The returned bytes are
/// zeroized when dropped.
pub fn derive_kek(
    passphrase: &[u8],
    salt: &[u8],
    t: u32,
    m_kib: u32,
    p: u32,
) -> Result<Zeroizing<[u8; OUTPUT_LENGTH_BYTES]>, KdfError> {
    argon2id_raw(passphrase, salt, SECRET_CONTENT_KEY, t, m_kib, p)
}

/// Compute the hex passphrase-hash the server stores for login verification.
/// Equivalent to `computePassphraseHash` in `kdf.ts`.
pub fn compute_passphrase_hash(
    passphrase: &[u8],
    salt: &[u8],
    t: u32,
    m_kib: u32,
    p: u32,
) -> Result<String, KdfError> {
    let bytes = argon2id_raw(passphrase, salt, SECRET_PASSPHRASE_HASH, t, m_kib, p)?;
    Ok(hex::encode(&bytes[..]))
}

/// Constant-time comparison of two passphrase hashes.
///
/// Both inputs are hex-encoded Argon2id outputs computed client-side. The
/// server never runs Argon2id — it only compares the hex strings the client
/// sends. Constant-time compare prevents timing attacks from distinguishing
/// "wrong first byte" vs "wrong last byte."
///
/// Returns `false` if either input is empty — an empty stored hash almost
/// certainly indicates an uninitialised or corrupted account row and must
/// never match any input.
pub fn verify_passphrase_hash(input_hash: &str, stored_hash: &str) -> bool {
    if input_hash.is_empty() || stored_hash.is_empty() {
        return false;
    }
    if input_hash.len() != stored_hash.len() {
        return false;
    }
    input_hash
        .as_bytes()
        .ct_eq(stored_hash.as_bytes())
        .unwrap_u8()
        == 1
}

#[cfg(test)]
mod tests {
    use super::*;

    fn salt16() -> [u8; 16] {
        let mut s = [0u8; 16];
        for (i, b) in s.iter_mut().enumerate() {
            *b = i as u8;
        }
        s
    }

    /// Ground-truth vectors generated from the web app's actual `hash-wasm`
    /// Argon2id, with salt = 0x00..0x0f and params t=2, m=19456, p=1. Rust's
    /// `argon2` crate must reproduce them exactly, in both derivations and for
    /// a multi-byte-UTF-8 passphrase. This is the JS-vs-Rust parity guard.
    #[test]
    fn argon2id_parity_with_hash_wasm() {
        let salt = salt16();

        let content = derive_kek(b"correcthorsebatterystaple", &salt, 2, 19456, 1).unwrap();
        assert_eq!(
            hex::encode(&content[..]),
            "c4f2a5f80cbc09dad6d985c1e2920d9725abfc9f93a53feee7e1961344d1c7b0"
        );

        let passhash =
            compute_passphrase_hash(b"correcthorsebatterystaple", &salt, 2, 19456, 1).unwrap();
        assert_eq!(
            passhash,
            "468d783b71a717dc47fb100f74a2cf23f1c17cb80c7f41ae222f25d0aad83b42"
        );

        let unicode = derive_kek("hunter2-æ-🔒".as_bytes(), &salt, 2, 19456, 1).unwrap();
        assert_eq!(
            hex::encode(&unicode[..]),
            "ce5f3b2c69f8f23809cf4b2e0cd0370b0d782774fb0b0de38fd23299fb5d697f"
        );
    }

    /// The two derivations must diverge for the same passphrase + salt — this
    /// is the domain-separation guarantee that keeps the server-visible
    /// passphrase hash useless as a content key.
    #[test]
    fn content_key_and_passphrase_hash_are_domain_separated() {
        let salt = salt16();
        let content = derive_kek(b"same-pass", &salt, 2, 19456, 1).unwrap();
        let passhash = compute_passphrase_hash(b"same-pass", &salt, 2, 19456, 1).unwrap();
        assert_ne!(hex::encode(&content[..]), passhash);
    }

    #[test]
    fn matching_hashes_accepted() {
        let h = "abc123def456";
        assert!(verify_passphrase_hash(h, h));
    }

    #[test]
    fn differing_hashes_rejected() {
        assert!(!verify_passphrase_hash("abc123def456", "abc123def457"));
    }

    #[test]
    fn different_length_rejected() {
        assert!(!verify_passphrase_hash("short", "muchlonger"));
    }

    #[test]
    fn empty_input_rejected() {
        assert!(!verify_passphrase_hash("", ""));
        assert!(!verify_passphrase_hash("", "abc123"));
        assert!(!verify_passphrase_hash("abc123", ""));
    }
}
