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
//!
//! The sealed box alone says nothing about who sealed it: anyone holding the
//! bridge's public key can make one, the server included. So the bridge also
//! makes an **approval secret** and hands it to the browser in the part of an
//! address that is never sent (or in a code the person types). The shared key
//! travels with a tag only a holder of that secret can compute, inside the box
//! ([`seal_shared_key`], [`open_shared_key`]).

use hkdf::Hkdf;
use rand::RngCore;
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use x25519_dalek::{PublicKey, StaticSecret};
use zeroize::Zeroizing;

use crate::ad::ad_for_bridge_wrap;
use crate::envelope::{decrypt_envelope, encrypt_envelope, EnvelopeError};
use crate::kdf::OUTPUT_LENGTH_BYTES;

const WRAP_INFO: &[u8] = b"superstow:bridge-wrap:v1";
const FINGERPRINT_LABEL: &[u8] = b"superstow:bridge-fingerprint:v1";
/// Characters in a fingerprint. Each carries 5 bits: 50 bits in all.
pub const FINGERPRINT_CHARS: usize = 10;
const WRAP_AUTH_INFO: &[u8] = b"superstow:bridge-wrap-auth:v1";
/// Characters in an approval secret. Each carries 5 random bits: 80 in all. A
/// guess can only be tried by sending the bridge a wrap, one at a time: the tag
/// that would let it be tested anywhere else is sealed to the bridge.
pub const APPROVAL_SECRET_CHARS: usize = 16;
const SHARED_KEY_BYTES: usize = 32;
const WRAP_TAG_BYTES: usize = 32;

#[derive(Debug, thiserror::Error)]
pub enum BridgeWrapError {
    #[error("the sealed key is malformed")]
    Malformed,
    #[error("the key agreement produced a weak secret")]
    WeakKey,
    #[error("the shared key was not authenticated with this bridge's approval secret")]
    Unauthenticated,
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

/// A new approval secret: Crockford base32, so it can be typed.
pub fn new_approval_secret() -> String {
    crate::crockford::encode_bytes(APPROVAL_SECRET_CHARS)
}

/// Whether `secret` has an approval secret's exact form.
pub fn is_approval_secret(secret: &str) -> bool {
    secret.len() == APPROVAL_SECRET_CHARS
        && secret
            .bytes()
            .all(|b| crate::crockford::ALPHABET.contains(&b))
}

/// The whole code a person can type when the address will not open, as
/// `XXXXX-XXXXX-XXXX-XXXX-XXXX-XXXX`: the fingerprint, then the approval secret.
pub fn approval_code(fingerprint: &str, secret: &str) -> String {
    let groups: Vec<&str> = secret
        .as_bytes()
        .chunks(4)
        .map(|c| std::str::from_utf8(c).unwrap_or(""))
        .collect();
    format!("{fingerprint}-{}", groups.join("-"))
}

/// HMAC-SHA256 under a key derived from the approval secret, over the wrap's
/// associated data (the account and the key version), the bridge's public key
/// and the shared key. HKDF-Extract is HMAC with the salt as its key (RFC 5869,
/// section 2.2), which saves a dependency for the one call.
fn wrap_tag(
    approval_secret: &str,
    ad: &[u8],
    recipient: &[u8; 32],
    shared_key: &[u8; SHARED_KEY_BYTES],
) -> [u8; WRAP_TAG_BYTES] {
    let mut auth_key = Zeroizing::new([0u8; OUTPUT_LENGTH_BYTES]);
    Hkdf::<Sha256>::new(None, approval_secret.as_bytes())
        .expand(WRAP_AUTH_INFO, auth_key.as_mut_slice())
        .expect("32 bytes is a valid HKDF output length");
    let mut message = Zeroizing::new(Vec::with_capacity(ad.len() + 32 + SHARED_KEY_BYTES));
    message.extend_from_slice(ad);
    message.extend_from_slice(recipient);
    message.extend_from_slice(shared_key);
    let (tag, _) = Hkdf::<Sha256>::extract(Some(auth_key.as_slice()), &message);
    tag.into()
}

/// Seal a shared key to a bridge, authenticated with its approval secret. The
/// plaintext is the key and then its tag.
pub fn seal_shared_key(
    recipient: &[u8; 32],
    shared_key: &[u8; SHARED_KEY_BYTES],
    account_id: &str,
    version: u32,
    approval_secret: &str,
) -> Result<String, BridgeWrapError> {
    if !is_approval_secret(approval_secret) {
        return Err(BridgeWrapError::Unauthenticated);
    }
    let ad = ad_for_bridge_wrap(account_id, version);
    let tag = wrap_tag(approval_secret, &ad, recipient, shared_key);
    let mut plaintext = Zeroizing::new([0u8; SHARED_KEY_BYTES + WRAP_TAG_BYTES]);
    plaintext[..SHARED_KEY_BYTES].copy_from_slice(shared_key);
    plaintext[SHARED_KEY_BYTES..].copy_from_slice(&tag);
    seal_to(recipient, plaintext.as_slice(), &ad)
}

/// Open what [`seal_shared_key`] sealed. A box that opens with no tag (anyone's
/// bare [`seal_to`]) or the wrong one is [`BridgeWrapError::Unauthenticated`].
pub fn open_shared_key(
    pair: &BridgeKeyPair,
    sealed: &str,
    account_id: &str,
    version: u32,
    approval_secret: &str,
) -> Result<Zeroizing<[u8; SHARED_KEY_BYTES]>, BridgeWrapError> {
    let ad = ad_for_bridge_wrap(account_id, version);
    let opened = open_sealed(pair, sealed, &ad)?;
    if opened.len() != SHARED_KEY_BYTES + WRAP_TAG_BYTES {
        return Err(BridgeWrapError::Unauthenticated);
    }
    let (key_bytes, tag) = opened.split_at(SHARED_KEY_BYTES);
    let mut shared_key = Zeroizing::new([0u8; SHARED_KEY_BYTES]);
    shared_key.copy_from_slice(key_bytes);
    let expected = wrap_tag(approval_secret, &ad, &pair.public, &shared_key);
    if !bool::from(expected.as_slice().ct_eq(tag)) {
        return Err(BridgeWrapError::Unauthenticated);
    }
    Ok(shared_key)
}

#[cfg(test)]
mod tests {
    use super::*;

    const SECRET: &str = "0123456789ABCDEF";

    #[test]
    fn an_authenticated_wrap_opens_under_its_secret() {
        let bridge = BridgeKeyPair::generate();
        let sealed = seal_shared_key(&bridge.public, &[7; 32], "acct", 2, SECRET).unwrap();
        let key = open_shared_key(&bridge, &sealed, "acct", 2, SECRET).unwrap();
        assert_eq!(*key, [7; 32]);
    }

    #[test]
    fn a_bare_sealed_box_is_refused() {
        let bridge = BridgeKeyPair::generate();
        let ad = ad_for_bridge_wrap("acct", 2);
        for plaintext in [&[7u8; 32][..], &[7u8; 64][..], &[][..], &[7u8; 96][..]] {
            let sealed = seal_to(&bridge.public, plaintext, &ad).unwrap();
            assert!(matches!(
                open_shared_key(&bridge, &sealed, "acct", 2, SECRET),
                Err(BridgeWrapError::Unauthenticated)
            ));
        }
    }

    #[test]
    fn the_tag_covers_every_field() {
        let bridge = BridgeKeyPair::generate();
        let other = BridgeKeyPair::generate();
        let ad = ad_for_bridge_wrap("acct", 2);
        let good = wrap_tag(SECRET, &ad, &bridge.public, &[7; 32]);
        let forged = |key: [u8; 32], tag: [u8; 32]| {
            let mut plaintext = [0u8; 64];
            plaintext[..32].copy_from_slice(&key);
            plaintext[32..].copy_from_slice(&tag);
            seal_to(&bridge.public, &plaintext, &ad).unwrap()
        };
        let opens = |sealed: &str, secret: &str| {
            open_shared_key(&bridge, sealed, "acct", 2, secret).map(|_| ())
        };
        assert!(opens(&forged([7; 32], good), SECRET).is_ok(), "the control");
        // Another key under this tag; a tag for another account, version, bridge
        // or secret; a tag with one bit flipped.
        let mut flipped = good;
        flipped[31] ^= 1;
        for sealed in [
            forged([8; 32], good),
            forged([7; 32], flipped),
            forged(
                [7; 32],
                wrap_tag(
                    SECRET,
                    &ad_for_bridge_wrap("other", 2),
                    &bridge.public,
                    &[7; 32],
                ),
            ),
            forged(
                [7; 32],
                wrap_tag(
                    SECRET,
                    &ad_for_bridge_wrap("acct", 3),
                    &bridge.public,
                    &[7; 32],
                ),
            ),
            forged([7; 32], wrap_tag(SECRET, &ad, &other.public, &[7; 32])),
            forged(
                [7; 32],
                wrap_tag("ZZZZZZZZZZZZZZZZ", &ad, &bridge.public, &[7; 32]),
            ),
        ] {
            assert!(matches!(
                opens(&sealed, SECRET),
                Err(BridgeWrapError::Unauthenticated)
            ));
        }
        let sealed = forged([7; 32], good);
        assert!(matches!(
            opens(&sealed, "ZZZZZZZZZZZZZZZZ"),
            Err(BridgeWrapError::Unauthenticated)
        ));
    }

    #[test]
    fn a_wrap_for_another_account_or_version_does_not_open() {
        let bridge = BridgeKeyPair::generate();
        let sealed = seal_shared_key(&bridge.public, &[7; 32], "acct", 2, SECRET).unwrap();
        assert!(open_shared_key(&bridge, &sealed, "other", 2, SECRET).is_err());
        assert!(open_shared_key(&bridge, &sealed, "acct", 3, SECRET).is_err());
    }

    #[test]
    fn nothing_is_sealed_under_a_malformed_secret() {
        let bridge = BridgeKeyPair::generate();
        for bad in [
            "",
            "short",
            "0123456789ABCDEFG",
            "0123456789abcdef",
            "0123456789ABCDEU",
        ] {
            assert!(matches!(
                seal_shared_key(&bridge.public, &[7; 32], "acct", 2, bad),
                Err(BridgeWrapError::Unauthenticated)
            ));
        }
    }

    #[test]
    fn a_new_secret_has_the_form_and_differs() {
        let a = new_approval_secret();
        assert!(is_approval_secret(&a), "{a}");
        assert_ne!(a, new_approval_secret());
    }

    #[test]
    fn the_typed_code_is_the_fingerprint_then_the_secret() {
        assert_eq!(
            approval_code("KG48S-00QZX", SECRET),
            "KG48S-00QZX-0123-4567-89AB-CDEF"
        );
    }

    /// `fixtures/bridge-wrap-auth-vectors.json`, computed outside this crate. The
    /// wraps in that file are opened in the bridge's tests and the browser's.
    #[test]
    fn the_tag_is_hmac_sha256_under_the_derived_key() {
        let public: [u8; 32] = hex::decode(VECTOR_PUBLIC).unwrap().try_into().unwrap();
        let shared: [u8; 32] = hex::decode(VECTOR_SHARED).unwrap().try_into().unwrap();
        let ad = ad_for_bridge_wrap("ACRN-0001", 2);
        assert_eq!(
            hex::encode(wrap_tag(VECTOR_SECRET, &ad, &public, &shared)),
            VECTOR_TAG
        );
    }

    const VECTOR_SECRET: &str = "7K3QZM9XWD4TPV2R";
    const VECTOR_PUBLIC: &str = "79a631eede1bf9c98f12032cdeadd0e7a079398fc786b88cc846ec89af85a51a";
    const VECTOR_SHARED: &str = "c0c1c2c3c4c5c6c7c8c9cacbcccdcecfd0d1d2d3d4d5d6d7d8d9dadbdcdddedf";
    const VECTOR_TAG: &str = "6cd17540f76febebc18fe8fc1f0d9a6b6f480340d5486ee578a3269df0d82031";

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
    pub(crate) const FINGERPRINT_VECTOR: &str = "Y29G8-85TPX";
}
