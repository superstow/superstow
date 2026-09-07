use crate::crockford::{encode_bytes, encode_from};
use hkdf::Hkdf;
use sha2::Sha256;

/// `ACRN-XXXX-XXXX-XXXX-XXXX` — 16 random Crockford chars in 4 groups (~80 bits).
pub fn new_account_id() -> String {
    let raw = encode_bytes(16);
    format!(
        "ACRN-{}-{}-{}-{}",
        &raw[0..4],
        &raw[4..8],
        &raw[8..12],
        &raw[12..16]
    )
}

/// `sess_<20 Crockford chars>` (~100 bits).
pub fn new_session_id() -> String {
    format!("sess_{}", encode_bytes(20))
}

/// `note_<16 Crockford chars>` (~80 bits).
pub fn new_note_id() -> String {
    format!("note_{}", encode_bytes(16))
}

/// `snap_<16 Crockford chars>`.
pub fn new_snapshot_id() -> String {
    format!("snap_{}", encode_bytes(16))
}

/// The snapshot id for a given body: `snap_<16 Crockford chars>` derived from
/// the body under the vault's content key rather than at random.
///
/// Same shape and same length as a minted one, which matters more than it
/// looks: the associated-data builders concatenate ids without delimiters and
/// are unambiguous only because every id is fixed-length.
///
/// Keyed, and deliberately so. Two machines of the same vault share the
/// content key, so they still agree on what to call a body without
/// coordinating — and a body that did not change does not acquire a new
/// identity just for being written again. But the key also means the id is not
/// a plain content hash: a server that only ever sees ids cannot test a guess
/// of a body against them, so the id stays meaningless to everything that does
/// not hold the key.
pub fn snapshot_id_for(content_key: &[u8; 32], body: &str) -> String {
    // HKDF-Expand with the content key as the PRK is a proper PRF over the
    // body: deterministic for holders of the key, unpredictable for anyone
    // else. (sha2 remains for the passphrase-hash path below.)
    let hk = Hkdf::<Sha256>::from_prk(content_key).expect("32 bytes is a valid SHA-256 PRK");
    let mut digest = [0u8; 32];
    hk.expand(body.as_bytes(), &mut digest)
        .expect("any output length is valid for expand");
    format!("snap_{}", encode_from(&digest, 16))
}

/// `op_<16 Crockford chars>`.
pub fn new_op_id() -> String {
    format!("op_{}", encode_bytes(16))
}

/// `prop_<16 Crockford chars>`.
pub fn new_proposal_id() -> String {
    format!("prop_{}", encode_bytes(16))
}

/// `pair_<16 Crockford chars>`.
pub fn new_pairing_id() -> String {
    format!("pair_{}", encode_bytes(16))
}

/// `mcp_<16 Crockford chars>` — a dynamically registered OAuth client.
pub fn new_oauth_client_id() -> String {
    format!("mcp_{}", encode_bytes(16))
}

/// 32 Crockford chars (~160 bits) — an OAuth authorization code.
pub fn new_oauth_code() -> String {
    encode_bytes(32)
}

/// 32 Crockford chars (~160 bits) — the relay's own `state` value on the
/// GitHub hop, and the CSRF guard for the redirect round trip.
pub fn new_oauth_state() -> String {
    encode_bytes(32)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::crockford::ALPHABET;
    use std::collections::HashSet;

    /// The same body must always produce the same id, and a different body a
    /// different one, or the id says nothing about the content.
    #[test]
    fn a_snapshot_id_follows_the_body() {
        let key = [7u8; 32];
        assert_eq!(
            snapshot_id_for(&key, "hello"),
            snapshot_id_for(&key, "hello")
        );
        assert_ne!(
            snapshot_id_for(&key, "hello"),
            snapshot_id_for(&key, "hello ")
        );
        assert_ne!(snapshot_id_for(&key, ""), snapshot_id_for(&key, "x"));
    }

    /// The id is keyed, not a plain hash: the same body under two keys yields
    /// two ids, so an id alone is no confirmation oracle for a guessed body.
    #[test]
    fn a_snapshot_id_is_meaningless_without_the_key() {
        assert_ne!(
            snapshot_id_for(&[7u8; 32], "hello"),
            snapshot_id_for(&[8u8; 32], "hello")
        );
    }

    /// Fixed length, like every other id here: the associated-data builders
    /// join ids without delimiters and are unambiguous only because of it.
    #[test]
    fn a_content_addressed_id_has_the_same_shape_as_a_minted_one() {
        for body in ["", "short", &"long ".repeat(1000)] {
            let derived = snapshot_id_for(&[7u8; 32], body);
            assert_eq!(derived.len(), new_snapshot_id().len(), "{derived}");
            assert!(derived.starts_with("snap_"));
            assert!(derived["snap_".len()..]
                .chars()
                .all(|c| ALPHABET.contains(&(c as u8))));
        }
    }

    #[test]
    fn account_id_format() {
        let id = new_account_id();
        let parts: Vec<&str> = id.split('-').collect();
        assert_eq!(parts.len(), 5);
        assert_eq!(parts[0], "ACRN");
        for part in &parts[1..] {
            assert_eq!(part.len(), 4);
            assert!(part.chars().all(|c| ALPHABET.contains(&(c as u8))));
        }
    }

    #[test]
    fn session_id_prefix_and_length() {
        let id = new_session_id();
        assert!(id.starts_with("sess_"));
        assert_eq!(id.len(), 5 + 20);
    }

    #[test]
    fn note_id_prefix_and_length() {
        let id = new_note_id();
        assert!(id.starts_with("note_"));
        assert_eq!(id.len(), 5 + 16);
    }

    #[test]
    fn snapshot_id_prefix() {
        let id = new_snapshot_id();
        assert!(id.starts_with("snap_"));
        assert_eq!(id.len(), 5 + 16);
    }

    #[test]
    fn op_id_prefix() {
        let id = new_op_id();
        assert!(id.starts_with("op_"));
        assert_eq!(id.len(), 3 + 16);
    }

    #[test]
    fn proposal_id_prefix() {
        let id = new_proposal_id();
        assert!(id.starts_with("prop_"));
        assert_eq!(id.len(), 5 + 16);
    }

    #[test]
    fn pairing_id_prefix() {
        let id = new_pairing_id();
        assert!(id.starts_with("pair_"));
        assert_eq!(id.len(), 5 + 16);
    }

    #[test]
    fn ids_are_unique() {
        let ids: HashSet<String> = (0..100).map(|_| new_note_id()).collect();
        assert_eq!(ids.len(), 100);
    }

    #[test]
    fn only_crockford_chars_in_account_id() {
        for _ in 0..20 {
            let id = new_account_id();
            // Skip the fixed prefix and dashes; check only the random payload.
            let stripped = id.replace("ACRN-", "").replace('-', "");
            assert_eq!(stripped.len(), 16);
            assert!(stripped.chars().all(|c| ALPHABET.contains(&(c as u8))));
        }
    }
}
