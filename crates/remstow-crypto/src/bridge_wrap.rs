//! Handing the shared key to a bridge without the server being able to read it.
//!
//! A bridge is a program the user runs that serves their shared notes to an
//! agent. It makes an X25519 key pair and sends the server only its public
//! key. The browser, which holds the content key, derives the shared key and
//! seals it to that public key; the server relays the sealed box and cannot
//! open it.
//!
//! Two things keep the server honest:
//!
//! - **The fingerprint.** The bridge shows the user a short code computed from
//!   its public key, and the browser recomputes it from the key the server
//!   hands over. A server that substituted its own key would have to find one
//!   with the same fingerprint (fifty bits) within the request's ten minutes.
//! - **The sealed box.** An ephemeral X25519 key agreement, HKDF-SHA256 over
//!   the shared secret bound to both public keys, then the same authenticated
//!   envelope every other blob uses, with associated data the caller binds.

use hkdf::Hkdf;
use rand::RngCore;
use sha2::{Digest, Sha256};
use x25519_dalek::{PublicKey, StaticSecret};
use zeroize::Zeroizing;

use crate::envelope::{decrypt_envelope, encrypt_envelope, EnvelopeError};
use crate::kdf::OUTPUT_LENGTH_BYTES;

const WRAP_INFO: &[u8] = b"remstow:bridge-wrap:v1";
const FINGERPRINT_LABEL: &[u8] = b"remstow:bridge-fingerprint:v1";
/// Characters in a fingerprint. Each carries 5 bits: 50 bits in all.
pub const FINGERPRINT_CHARS: usize = 10;

#[derive(Debug, thiserror::Error)]
pub enum BridgeWrapError {
    #[error("the sealed key is malformed")]
    Malformed,
    #[error("the key agreement produced a weak secret")]
    WeakKey,
    #[error(transparent)]
    Envelope(#[from] EnvelopeError),
}

/// A bridge's key pair. The secret half never leaves the bridge.
pub struct BridgeKeyPair {
    pub secret: Zeroizing<[u8; 32]>,
    pub public: [u8; 32],
}

impl BridgeKeyPair {
    pub fn generate() -> Self {
        let mut bytes = Zeroizing::new([0u8; 32]);
        rand::thread_rng().fill_bytes(bytes.as_mut_slice());
        Self::from_secret(bytes)
    }

    pub fn from_secret(secret: Zeroizing<[u8; 32]>) -> Self {
        let public = PublicKey::from(&StaticSecret::from(*secret)).to_bytes();
        Self { secret, public }
    }
}

/// The code a person compares between the bridge and the browser, as
/// `XXXXX-XXXXX` in Crockford base32 (no I, L, O or U to misread).
pub fn fingerprint(public: &[u8; 32]) -> String {
    let digest = Sha256::new()
        .chain_update(FINGERPRINT_LABEL)
        .chain_update(public)
        .finalize();
    let code = crate::crockford::encode_from(&digest, FINGERPRINT_CHARS);
    format!("{}-{}", &code[..5], &code[5..])
}

fn wrap_key(
    shared_secret: &[u8; 32],
    ephemeral: &[u8; 32],
    recipient: &[u8; 32],
) -> Result<Zeroizing<[u8; 32]>, BridgeWrapError> {
    // An all-zero agreement means a low-order public key was supplied, which
    // would make the wrap key predictable.
    if shared_secret.iter().all(|b| *b == 0) {
        return Err(BridgeWrapError::WeakKey);
    }
    let mut salt = [0u8; 64];
    salt[..32].copy_from_slice(ephemeral);
    salt[32..].copy_from_slice(recipient);
    let hk = Hkdf::<Sha256>::new(Some(&salt), shared_secret);
    let mut key = Zeroizing::new([0u8; OUTPUT_LENGTH_BYTES]);
    hk.expand(WRAP_INFO, key.as_mut_slice())
        .expect("32 bytes is a valid HKDF output length");
    Ok(key)
}

/// Seal `plaintext` to a bridge's public key. The result is
/// `base64url(ephemeral public key) "." envelope`.
pub fn seal_to(
    recipient: &[u8; 32],
    plaintext: &[u8],
    ad: &[u8],
) -> Result<String, BridgeWrapError> {
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
    let ephemeral = BridgeKeyPair::generate();
    let shared = StaticSecret::from(*ephemeral.secret)
        .diffie_hellman(&PublicKey::from(*recipient))
        .to_bytes();
    let key = wrap_key(&shared, &ephemeral.public, recipient)?;
    let envelope = encrypt_envelope(plaintext, &key, ad)?;
    Ok(format!(
        "{}.{envelope}",
        URL_SAFE_NO_PAD.encode(ephemeral.public)
    ))
}

/// Open what [`seal_to`] sealed, with the bridge's secret key.
pub fn open_sealed(
    pair: &BridgeKeyPair,
    sealed: &str,
    ad: &[u8],
) -> Result<Zeroizing<Vec<u8>>, BridgeWrapError> {
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
    let (eph_b64, envelope) = sealed.split_once('.').ok_or(BridgeWrapError::Malformed)?;
    let eph: [u8; 32] = URL_SAFE_NO_PAD
        .decode(eph_b64)
        .ok()
        .and_then(|v| v.try_into().ok())
        .ok_or(BridgeWrapError::Malformed)?;
    let shared = StaticSecret::from(*pair.secret)
        .diffie_hellman(&PublicKey::from(eph))
        .to_bytes();
    let key = wrap_key(&shared, &eph, &pair.public)?;
    Ok(Zeroizing::new(decrypt_envelope(envelope, &key, ad)?))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_bridge_opens_what_was_sealed_to_it() {
        let bridge = BridgeKeyPair::generate();
        let sealed = seal_to(&bridge.public, b"the shared key", b"ad").unwrap();
        assert_eq!(
            &open_sealed(&bridge, &sealed, b"ad").unwrap()[..],
            b"the shared key"
        );
    }

    #[test]
    fn another_key_or_another_ad_cannot_open_it() {
        let bridge = BridgeKeyPair::generate();
        let other = BridgeKeyPair::generate();
        let sealed = seal_to(&bridge.public, b"secret", b"ad").unwrap();
        assert!(open_sealed(&other, &sealed, b"ad").is_err());
        assert!(open_sealed(&bridge, &sealed, b"other ad").is_err());
        assert!(matches!(
            open_sealed(&bridge, "no-dot-here", b"ad"),
            Err(BridgeWrapError::Malformed)
        ));
    }

    #[test]
    fn a_low_order_public_key_is_refused() {
        // The identity point: every agreement with it is all zeroes.
        assert!(matches!(
            seal_to(&[0u8; 32], b"secret", b"ad"),
            Err(BridgeWrapError::WeakKey)
        ));
    }

    #[test]
    fn the_fingerprint_is_stable_readable_and_key_specific() {
        let a = BridgeKeyPair::from_secret(Zeroizing::new([7u8; 32]));
        let b = BridgeKeyPair::from_secret(Zeroizing::new([8u8; 32]));
        let fp = fingerprint(&a.public);
        assert_eq!(fp, fingerprint(&a.public));
        assert_ne!(fp, fingerprint(&b.public));
        assert_eq!(fp.len(), FINGERPRINT_CHARS + 1);
        assert!(fp
            .chars()
            .all(|c| c == '-' || crate::crockford::ALPHABET.contains(&(c as u8))));
    }

    /// Pinned so the browser's copy (which computes the same fingerprint from
    /// the public key the server relays) can be checked against it.
    #[test]
    fn the_fingerprint_vector_is_pinned() {
        assert_eq!(fingerprint(&[0x11u8; 32]), FINGERPRINT_VECTOR);
    }

    // Computed independently: SHA-256 over the label and the key, each of the
    // first ten bytes taken mod 32 into the Crockford alphabet.
    pub(crate) const FINGERPRINT_VECTOR: &str = "KG48S-00QZX";
}
