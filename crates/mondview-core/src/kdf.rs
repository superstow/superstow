use subtle::ConstantTimeEq;

/// Constant-time comparison of two passphrase hashes.
///
/// Both inputs are hex-encoded Argon2id outputs computed client-side.
/// The server never runs Argon2id — it only compares the hex strings the
/// client sends. Constant-time compare prevents timing attacks from
/// distinguishing "wrong first byte" vs "wrong last byte."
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
