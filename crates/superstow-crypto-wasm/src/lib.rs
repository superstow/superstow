//! wasm-bindgen bindings for `superstow-crypto`, consumed by the web app to
//! replace `hash-wasm` (KDF) and `@noble/ciphers` (envelope). One Rust
//! implementation backs both the server (native) and the browser (wasm), so
//! ciphertext is byte-identical across languages.
//!
//! Decrypt/encrypt errors are surfaced with the same string codes the
//! TypeScript `EnvelopeError` uses (`version_mismatch` / `ad_mismatch` /
//! `decrypt_failed` / `malformed`) so existing call sites are unchanged.

use base64::{engine::general_purpose::STANDARD, Engine as _};
use superstow_crypto::envelope::EnvelopeError;
use superstow_crypto::{decrypt_envelope, encrypt_envelope, kdf};
use wasm_bindgen::prelude::*;

/// Map a core envelope error to the TypeScript `EnvelopeErrorCode` string.
fn envelope_error_code(e: &EnvelopeError) -> &'static str {
    match e {
        EnvelopeError::BadVersion(_) => "version_mismatch",
        EnvelopeError::AdMismatch => "ad_mismatch",
        EnvelopeError::DecryptionFailed => "decrypt_failed",
        EnvelopeError::Malformed(_) | EnvelopeError::AdTooLong(_) => "malformed",
    }
}

fn key32(key: &[u8]) -> Result<[u8; 32], JsError> {
    key.try_into()
        .map_err(|_| JsError::new("malformed: key must be 32 bytes"))
}

fn decode_salt(salt_b64: &str) -> Result<Vec<u8>, JsError> {
    STANDARD
        .decode(salt_b64)
        .map_err(|_| JsError::new("malformed: salt is not valid base64"))
}

/// Derive the 32 byte key-encryption key (KEK), which unwraps the random
/// content key. Mirrors `deriveKek` in `kdf.ts`.
#[wasm_bindgen(js_name = deriveKek)]
pub fn derive_kek(
    passphrase: &str,
    salt_b64: &str,
    t: u32,
    m: u32,
    p: u32,
) -> Result<Vec<u8>, JsError> {
    let salt = decode_salt(salt_b64)?;
    let key = kdf::derive_kek(passphrase.as_bytes(), &salt, t, m, p)
        .map_err(|e| JsError::new(&e.to_string()))?;
    // Crossing the wasm boundary requires an owned copy; wasm-bindgen frees the
    // wasm-side buffer without zeroizing it. This is unavoidable here and the
    // caller (the browser) holds the raw key by design, so the marginal
    // exposure over the native path's Zeroizing return is negligible.
    Ok(key.to_vec())
}

/// Compute the hex passphrase hash. Mirrors `computePassphraseHash` in `kdf.ts`.
#[wasm_bindgen(js_name = computePassphraseHash)]
pub fn compute_passphrase_hash(
    passphrase: &str,
    salt_b64: &str,
    t: u32,
    m: u32,
    p: u32,
) -> Result<String, JsError> {
    let salt = decode_salt(salt_b64)?;
    kdf::compute_passphrase_hash(passphrase.as_bytes(), &salt, t, m, p)
        .map_err(|e| JsError::new(&e.to_string()))
}

/// Encrypt an envelope. Mirrors `encryptEnvelope` in `envelope.ts`.
#[wasm_bindgen(js_name = encryptEnvelope)]
pub fn encrypt_envelope_js(plaintext: &[u8], key: &[u8], ad: &[u8]) -> Result<String, JsError> {
    let key = key32(key)?;
    encrypt_envelope(plaintext, &key, ad).map_err(|e| JsError::new(envelope_error_code(&e)))
}

/// Decrypt an envelope. Mirrors `decryptEnvelope` in `envelope.ts`; the thrown
/// error's message is the `EnvelopeErrorCode`.
#[wasm_bindgen(js_name = decryptEnvelope)]
pub fn decrypt_envelope_js(envelope_b64: &str, key: &[u8], ad: &[u8]) -> Result<Vec<u8>, JsError> {
    let key = key32(key)?;
    decrypt_envelope(envelope_b64, &key, ad).map_err(|e| JsError::new(envelope_error_code(&e)))
}

/// Derive shared key version `version` from the content key, for sealing the
/// notes agents may read. Mirrors `derive_shared_key_version`.
#[wasm_bindgen(js_name = deriveSharedKey)]
pub fn derive_shared_key_js(content_key: &[u8], version: u32) -> Result<Vec<u8>, JsError> {
    let key = key32(content_key)?;
    superstow_crypto::derive_shared_key_version(&key, version)
        .map(|k| k.to_vec())
        .ok_or_else(|| JsError::new("malformed: shared key versions start at 1"))
}

/// The code a person compares between a bridge and the browser.
#[wasm_bindgen(js_name = bridgeFingerprint)]
pub fn bridge_fingerprint_js(public_key: &[u8]) -> Result<String, JsError> {
    Ok(superstow_crypto::bridge_wrap::fingerprint(&key32(
        public_key,
    )?))
}

/// Seal a shared key to a bridge's X25519 public key, authenticated with the
/// approval secret it gave this browser. The only way a browser wraps a key.
#[wasm_bindgen(js_name = sealSharedKeyToBridge)]
pub fn seal_shared_key_to_bridge_js(
    public_key: &[u8],
    shared_key: &[u8],
    account_id: &str,
    version: u32,
    approval_secret: &str,
) -> Result<String, JsError> {
    superstow_crypto::bridge_wrap::seal_shared_key(
        &key32(public_key)?,
        &key32(shared_key)?,
        account_id,
        version,
        approval_secret,
    )
    .map_err(|e| JsError::new(&e.to_string()))
}

/// The AD for a note snapshot. The browser's only builder for it, so the bytes
/// cannot drift from the bridge's.
#[wasm_bindgen(js_name = adForSnapshot)]
pub fn ad_for_snapshot_js(note_id: &str, snapshot_id: &str) -> Vec<u8> {
    superstow_crypto::ad_for_snapshot(note_id, snapshot_id)
}

/// The AD for a proposal body, from the same one implementation.
#[wasm_bindgen(js_name = adForProposal)]
pub fn ad_for_proposal_js(proposal_id: &str, pairing_id: &str) -> Vec<u8> {
    superstow_crypto::ad_for_proposal(proposal_id, pairing_id)
}

/// A new note id, in the one shape the bridge also mints.
#[wasm_bindgen(js_name = newNoteId)]
pub fn new_note_id_js() -> String {
    superstow_crypto::new_note_id()
}
