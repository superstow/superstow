//! The at-rest envelope for a relay's pairing material.
//!
//! A relay's tenant file holds, per pairing, the pairing key and the
//! shared-key wrap — the only material it holds that opens anything. Both
//! are sealed here under one server-wide key derived from
//! `RELAY_AT_REST_KEY`, bound to `(account, pairing)` so a sealed value
//! cannot be transplanted into another row or another tenant's file.
//!
//! What this defends: backups, disks and stolen images — the restic copy
//! and the file on a dead host. What it does not defend: a running root,
//! which holds the key in memory either way. State that limit rather than
//! a reassurance.

use mondview_core::{decrypt_envelope, encrypt_envelope};
use zeroize::Zeroizing;

/// The HKDF info label. A version bump (`:v2`) re-derives a different key,
/// which is how rotation would ship: re-seal every pairing under the new
/// derivation and drop the old key.
const AT_REST_LABEL: &[u8] = b"mondview:relay-at-rest:v1";

/// Derive the 32 byte sealing key from the deployment secret. Accepts any
/// non-empty secret: sops provisions whatever string it provisions, and
/// HKDF turns it into a uniform key so nothing about the secret's shape
/// leaks through the stored blobs.
///
/// `None` when the secret is missing or empty — relay mode refuses to
/// start without one rather than writing plaintext pairing material.
pub fn derive_at_rest_key(secret: &str) -> Option<Zeroizing<[u8; 32]>> {
    use hkdf::Hkdf;
    use sha2::Sha256;
    if secret.is_empty() {
        return None;
    }
    let hk = Hkdf::<Sha256>::new(Some(AT_REST_LABEL), secret.as_bytes());
    let mut out = Zeroizing::new([0u8; 32]);
    hk.expand(AT_REST_LABEL, out.as_mut_slice())
        .expect("32 bytes is a valid HKDF output length");
    Some(out)
}

/// Seal one column value. `plaintext` is the exact string the pairing
/// model would otherwise store in the clear (the base64 pairing key, or
/// the base64 shared-key wrap envelope).
pub fn seal_at_rest(
    key: &[u8; 32],
    account_id: &str,
    pairing_id: &str,
    plaintext: &str,
) -> Result<String, mondview_core::EnvelopeError> {
    encrypt_envelope(
        plaintext.as_bytes(),
        key,
        &mondview_core::ad_for_relay_at_rest(account_id, pairing_id),
    )
}

/// Open one column value. A failure is the caller's signal that the row is
/// unusable — a tampered or foreign blob must not quietly degrade into
/// plaintext interpretation.
pub fn open_at_rest(
    key: &[u8; 32],
    account_id: &str,
    pairing_id: &str,
    sealed: &str,
) -> Option<String> {
    let plaintext = decrypt_envelope(
        sealed,
        key,
        &mondview_core::ad_for_relay_at_rest(account_id, pairing_id),
    )
    .ok()?;
    String::from_utf8(plaintext).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key() -> Zeroizing<[u8; 32]> {
        derive_at_rest_key("sops-provided-secret").expect("non-empty secret derives")
    }

    #[test]
    fn an_empty_secret_derives_nothing() {
        assert!(derive_at_rest_key("").is_none());
    }

    #[test]
    fn sealed_material_round_trips() {
        let k = key();
        let sealed = seal_at_rest(&k, "ACRN-001", "pair-001", "pair-base64-value").unwrap();
        assert_ne!(sealed, "pair-base64-value");
        assert_eq!(
            open_at_rest(&k, "ACRN-001", "pair-001", &sealed).as_deref(),
            Some("pair-base64-value")
        );
    }

    /// A value sealed for one pairing must not open as another — the AD
    /// binds account and pairing, so a transplant from a sibling row (same
    /// key, similar shape) fails the Poly1305 check instead of serving the
    /// wrong pairing's material.
    #[test]
    fn a_sealed_value_does_not_open_under_another_binding() {
        let k = key();
        let sealed = seal_at_rest(&k, "ACRN-001", "pair-001", "material").unwrap();
        assert!(open_at_rest(&k, "ACRN-001", "pair-002", &sealed).is_none());
        assert!(open_at_rest(&k, "ACRN-002", "pair-001", &sealed).is_none());
    }

    /// Two deployments derive different keys from different secrets, so a
    /// tenant file copied between hosts does not open until the secret
    /// moves with it.
    #[test]
    fn different_secrets_yield_different_keys() {
        let a = derive_at_rest_key("secret-one").unwrap();
        let b = derive_at_rest_key("secret-two").unwrap();
        let sealed = seal_at_rest(&a, "ACRN-001", "pair-001", "material").unwrap();
        assert!(open_at_rest(&b, "ACRN-001", "pair-001", &sealed).is_none());
    }

    /// A plaintext value from a pre-envelope file must not be mistaken for
    /// a sealed one: the read path refuses rather than degrading.
    #[test]
    fn plaintext_is_not_accepted_as_sealed() {
        let k = key();
        assert!(open_at_rest(&k, "ACRN-001", "pair-001", "pair-raw-base64").is_none());
    }
}
