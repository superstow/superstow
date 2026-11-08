//! The shared key: what an agent's side is given instead of the vault key.
//!
//! Whatever serves read tools to a generic MCP client has to decrypt on its own
//! side — the client speaks JSON-RPC and receives text, and cannot do
//! superstow's crypto. That much is forced. It does **not** follow that it must
//! hold the key to everything, and it does not: the shared set is sealed under
//! a key derived one-way from the content key, so compromising whatever holds
//! it, its storage, its backups or its host yields the shared key alone.
//!
//! ```text
//! shared_key = HKDF-Expand(content_key, "superstow:shared-key:v1")
//! ```
//!
//! Derivation rather than a second stored key, deliberately: the shared key is
//! reconstructible from the content key, so it is never stored, never wrapped at
//! a door, and `key_wraps` is untouched. The property given up — a compromised
//! content key also yields the shared key — describes a situation that is
//! already lost.

use hkdf::Hkdf;
use sha2::Sha256;
use zeroize::Zeroizing;

use crate::kdf::OUTPUT_LENGTH_BYTES;

/// Domain-separation label for the shared key.
///
/// Rotation is a bump of this label: derive under `:v2`, re-seal the shared set,
/// and every blob still sealed under `:v1` becomes undecryptable — which is the
/// only thing that reaches ciphertext already written to a backup.
///
/// Adding `:v2` is therefore not a change to this constant but a second one
/// alongside it, introduced together with the storage that records which version
/// a given blob was sealed under. Editing this value in place would orphan every
/// blob sealed under it, with no error to say so.
pub const SHARED_KEY_LABEL_V1: &[u8] = b"superstow:shared-key:v1";

/// Derive the shared key from the vault's content key.
///
/// # Why expand-only
///
/// HKDF is extract-then-expand, and the extract step exists to condense a
/// non-uniform input (a Diffie-Hellman output, a passphrase) into a uniform
/// pseudorandom key. The content key is already 32 uniformly random bytes, so
/// extract has nothing to do and RFC 5869 §3.3 says as much. Expanding directly
/// from it, with the label as `info`, is the precise operation: domain-separated
/// subkey derivation from an existing key.
///
/// The result is returned in [`Zeroizing`] so it is scrubbed when dropped, the
/// same handling every other derived key in this crate gets.
pub fn derive_shared_key(
    content_key: &[u8; OUTPUT_LENGTH_BYTES],
) -> Zeroizing<[u8; OUTPUT_LENGTH_BYTES]> {
    // `from_prk` only fails when the PRK is shorter than the hash output; a
    // 32 byte key against SHA-256's 32 byte output can never take that branch.
    let hk = Hkdf::<Sha256>::from_prk(content_key.as_slice())
        .expect("content key is 32 bytes, the SHA-256 output length");
    let mut out = Zeroizing::new([0u8; OUTPUT_LENGTH_BYTES]);
    // `expand` fails only on an invalid output length (> 255 * HashLen).
    hk.expand(SHARED_KEY_LABEL_V1, out.as_mut_slice())
        .expect("32 bytes is a valid HKDF output length");
    out
}

/// Derive shared key version `version` (1 and up). Version 1 is exactly
/// [`derive_shared_key`]; each later one is the label with its number bumped.
///
/// Rotation moves an account to the next version: every shared note is
/// re-sealed under it and the new key is wrapped for the bridges that remain,
/// so a revoked bridge's copy of the old key opens nothing written after.
/// Returns `None` for version 0, which names no key.
pub fn derive_shared_key_version(
    content_key: &[u8; OUTPUT_LENGTH_BYTES],
    version: u32,
) -> Option<Zeroizing<[u8; OUTPUT_LENGTH_BYTES]>> {
    if version == 0 {
        return None;
    }
    let label = format!("superstow:shared-key:v{version}");
    let hk = Hkdf::<Sha256>::from_prk(content_key.as_slice())
        .expect("content key is 32 bytes, the SHA-256 output length");
    let mut out = Zeroizing::new([0u8; OUTPUT_LENGTH_BYTES]);
    hk.expand(label.as_bytes(), out.as_mut_slice())
        .expect("32 bytes is a valid HKDF output length");
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key(fill: u8) -> [u8; OUTPUT_LENGTH_BYTES] {
        [fill; OUTPUT_LENGTH_BYTES]
    }

    /// Ground-truth vector, pinned because rotation is expressed as a *label*
    /// bump: if the derivation itself drifted, every shared-key blob would
    /// become undecryptable with no error naming the cause, and the label would
    /// still read `:v1`.
    ///
    /// Not a self-echo. The expected bytes were computed independently from
    /// RFC 5869 — `HMAC-SHA256(prk, info ‖ 0x01)` truncated to 32 bytes, with
    /// `prk` = 32 copies of `0x2a` — rather than recorded from this function's
    /// own output, so the vector checks the `hkdf` crate is doing what the
    /// derivation contract above says, as well as checking for drift.
    #[test]
    fn shared_key_derivation_is_pinned() {
        let derived = derive_shared_key(&key(0x2a));
        assert_eq!(
            hex::encode(&derived[..]),
            "c4453d798f39bb851daade5a1ebcb1ffe4b3fa38f12367ae9c4882c2bedbd49b",
            "the shared-key derivation changed; see the note above"
        );
    }

    /// Version 1 is the original derivation, byte for byte; version 2 is pinned
    /// from an independent RFC 5869 computation, like the vector above.
    #[test]
    fn versioned_derivation_extends_the_original() {
        let content = key(0x2a);
        assert_eq!(
            derive_shared_key_version(&content, 1).unwrap()[..],
            derive_shared_key(&content)[..]
        );
        assert_eq!(
            hex::encode(&derive_shared_key_version(&content, 2).unwrap()[..]),
            "5fd8a5dda36b2feb6d205cf00d92cd4cf6028563f9672a697803b978a666c8a7"
        );
        assert!(derive_shared_key_version(&content, 0).is_none());
    }

    /// The whole point: what the agent's side is given is not the vault key.
    #[test]
    fn shared_key_is_not_the_content_key() {
        let content = key(0x2a);
        let shared = derive_shared_key(&content);
        assert_ne!(&shared[..], &content[..]);
    }

    #[test]
    fn derivation_is_deterministic() {
        assert_eq!(
            derive_shared_key(&key(7))[..],
            derive_shared_key(&key(7))[..]
        );
    }

    /// Two vaults must not end up sharing a shared key.
    #[test]
    fn different_content_keys_derive_different_shared_keys() {
        assert_ne!(
            derive_shared_key(&key(1))[..],
            derive_shared_key(&key(2))[..]
        );
    }
}
