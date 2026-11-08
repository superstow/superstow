//! Argon2id key derivation and passphrase-hash verification.
//!
//! Two derivations from the user's passphrase, distinguished by Argon2id's
//! `secret` parameter (RFC 9106 §3.1) so the value the server sees can never
//! be used to open anything:
//!   - the 32 byte **key-encryption key** (KEK), which wraps the random
//!     content key; it never encrypts notes itself, and
//!   - the **passphrase hash** (sent to authenticate). The server stores a
//!     further hash of it ([`stored_passphrase_hash`]), never the value
//!     itself, so a copied database cannot be replayed at login.
//!
//! Derived key material is returned wrapped in [`Zeroizing`] so the bytes are
//! scrubbed from memory when the caller drops them.
//!
//! Domain separators are stable labels. Changing them re-keys every vault.

use argon2::{Algorithm, Argon2, Params, Version};
use subtle::ConstantTimeEq;
use zeroize::Zeroizing;

/// Argon2id domain separator for the key-encryption key.
///
/// Distinct from the passphrase-hash separator so the value a server sees can
/// never be used as the KEK. The bytes still say "content-key" because the
/// KEK once was the content key; changing them would re-key every vault, so a
/// later bump is a new `:v2` label, not a rewrite of these bytes.
pub const SECRET_CONTENT_KEY: &[u8] = b"superstow:content-key:v1";
/// Domain-separation secret for the passphrase hash.
pub const SECRET_PASSPHRASE_HASH: &[u8] = b"superstow:passphrase-hash:v1";

/// Domain label for the server-side hash of the passphrase hash.
pub const STORED_PASSPHRASE_HASH_LABEL: &[u8] = b"superstow:stored-passphrase-hash:v1";

/// Derived output length in bytes (32 = a 256 bit key).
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

/// Derive the 32 byte **key-encryption key** from a passphrase + KDF params.
/// Not the content key.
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

/// What the server stores for a client passphrase hash, and compares against.
///
/// The client hash is an Argon2id output, so it is already expensive to guess
/// from; what it lacked was protection from **replay**. Stored verbatim, a
/// copy of the database was a working login for every account: send the
/// stored value and it matched. Storing SHA-256 of it (domain-labelled) means
/// the stored value is not the thing login accepts. A fast hash is enough
/// because the input already carries Argon2id's cost.
///
/// Returns 64 lowercase hex characters, the same shape as the client hash.
pub fn stored_passphrase_hash(client_hash: &str) -> String {
    use sha2::{Digest, Sha256};
    let mut h = Sha256::new();
    h.update(STORED_PASSPHRASE_HASH_LABEL);
    h.update(client_hash.as_bytes());
    hex::encode(h.finalize())
}

/// Constant-time comparison of two passphrase hashes.
///
/// Both inputs are hex strings of the same shape. The server never runs
/// Argon2id: it compares [`stored_passphrase_hash`] of what the client sends
/// against what it stored. Constant-time compare prevents timing attacks from distinguishing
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

    /// Ground-truth vectors for salt = 0x00..0x0f and params t=2, m=19456, p=1.
    /// Regenerated when the domain-separation labels last changed.
    #[test]
    fn argon2id_parity_with_hash_wasm() {
        let salt = salt16();

        let content = derive_kek(b"correcthorsebatterystaple", &salt, 2, 19456, 1).unwrap();
        assert_eq!(
            hex::encode(&content[..]),
            "1ddffa0341a5e5fd7b42197fcbb23772191e7ec32820af06ddba6d78871f3064"
        );

        let passhash =
            compute_passphrase_hash(b"correcthorsebatterystaple", &salt, 2, 19456, 1).unwrap();
        assert_eq!(
            passhash,
            "33739d2a5a9c025a3ef93b7d35a998d6620f223a08fd962a525c3be85e3587d9"
        );

        let unicode = derive_kek("hunter2-æ-🔒".as_bytes(), &salt, 2, 19456, 1).unwrap();
        assert_eq!(
            hex::encode(&unicode[..]),
            "ece5a240c7c0cbd58db08311e40e0805f2506ceecbf46c6972cef4e8edcf7dfa"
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

    /// Pinned, so the stored form cannot change silently and lock everyone out.
    #[test]
    fn stored_passphrase_hash_is_pinned_and_not_the_input() {
        let client = "33739d2a5a9c025a3ef93b7d35a998d6620f223a08fd962a525c3be85e3587d9";
        let stored = stored_passphrase_hash(client);
        assert_eq!(stored.len(), 64);
        assert_ne!(stored, client);
        assert_eq!(stored, stored_passphrase_hash(client));
        // Replaying the stored value does not reproduce it.
        assert_ne!(stored_passphrase_hash(&stored), stored);
        assert_eq!(stored, STORED_VECTOR);
    }

    /// Computed independently: `printf "superstow:stored-passphrase-hash:v1<client>" | sha256sum`.
    const STORED_VECTOR: &str = "7aea331c4e553c9d0f27c8c350272566c2a53f9d0d51500bc18db57a79c386c1";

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
