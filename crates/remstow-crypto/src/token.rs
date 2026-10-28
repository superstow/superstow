use crate::crockford::{encode_bytes, ALPHABET};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

/// Generate a pairing bearer token.
///
/// Format: `<pairing_id>.<32-char Crockford base32 secret>` (~160 bits entropy).
///
/// Returns `(token, secret_hash)` where `secret_hash` is the hex-encoded
/// SHA-256 of the base32 secret string. SHA-256 without a slow KDF is
/// appropriate here because the secret carries 160 bits of entropy — an
/// attacker cannot pre-compute a rainbow table, so a memory-hard KDF would
/// add latency with no security benefit.
/// A random secret of 32 Crockford characters (160 bits), for one-off
/// credentials such as a bridge's poll secret.
pub fn random_secret() -> String {
    encode_bytes(32)
}

pub fn generate_pairing_bearer(pairing_id: &str) -> (String, String) {
    let secret_str = encode_bytes(32);
    let token = format!("{pairing_id}.{secret_str}");
    // Hash the base32 string. The raw bytes that produced the base32 chars
    // cannot be recovered (b and b+32 map to the same character), so hashing
    // the canonical string form is the only stable representation.
    let hash = hex::encode(Sha256::digest(secret_str.as_bytes()));
    (token, hash)
}

/// The id a session is stored under: the hex SHA-256 of its bearer token.
///
/// The server keeps only this, so a copy of the database (or its backup)
/// holds no working session. Plain SHA-256 is enough for the same reason as
/// pairing tokens: the token is random with 100 bits of entropy, so there is
/// nothing to guess. Being a hash, it is also safe to show as a handle, so the
/// session list can name other devices without handing out their tokens.
pub fn session_id_for(bearer: &str) -> String {
    hex::encode(Sha256::digest(bearer.as_bytes()))
}

/// Verify a pairing bearer token against the stored hash.
///
/// Parses the token, checks the embedded pairing ID, then constant-time-
/// compares `SHA-256(secret_str)` against the stored hash. Returns `false`
/// on any parse or auth failure without distinguishing the cause.
pub fn verify_pairing_bearer(token: &str, stored_hash: &str, pairing_id: &str) -> bool {
    let Some((token_pid, secret_str)) = token.split_once('.') else {
        return false;
    };

    // Constant-time comparison — consistent with the rest of the crate's
    // security posture even though the pairing ID is not strictly secret.
    if token_pid.len() != pairing_id.len()
        || token_pid
            .as_bytes()
            .ct_eq(pairing_id.as_bytes())
            .unwrap_u8()
            == 0
    {
        return false;
    }

    if secret_str.len() != 32 {
        return false;
    }
    if !secret_str.chars().all(|c| ALPHABET.contains(&(c as u8))) {
        return false;
    }

    let candidate_hash = hex::encode(Sha256::digest(secret_str.as_bytes()));
    candidate_hash
        .as_bytes()
        .ct_eq(stored_hash.as_bytes())
        .unwrap_u8()
        == 1
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn session_id_is_a_stable_hash_not_the_token() {
        let token = "sess_ABCDEFGHJKMNPQRSTVWXYZ0123456789ABCD";
        let id = session_id_for(token);
        assert_eq!(id, session_id_for(token));
        assert_eq!(id.len(), 64);
        assert!(!id.contains(token));
        assert_ne!(id, session_id_for("sess_other"));
    }

    #[test]
    fn generate_and_verify_round_trip() {
        let pid = "pair_ABCD1234EFGH5678";
        let (token, hash) = generate_pairing_bearer(pid);
        assert!(verify_pairing_bearer(&token, &hash, pid));
    }

    #[test]
    fn wrong_pairing_id_rejected() {
        let (token, hash) = generate_pairing_bearer("pair_correct");
        assert!(!verify_pairing_bearer(&token, &hash, "pair_wrong"));
    }

    #[test]
    fn tampered_secret_rejected() {
        let pid = "pair_test";
        let (mut token, hash) = generate_pairing_bearer(pid);
        let last = token.pop().unwrap();
        let replacement = if last == '0' { '1' } else { '0' };
        token.push(replacement);
        assert!(!verify_pairing_bearer(&token, &hash, pid));
    }

    #[test]
    fn token_format_has_dot_separator() {
        let pid = "pair_test";
        let (token, _) = generate_pairing_bearer(pid);
        let parts: Vec<&str> = token.splitn(2, '.').collect();
        assert_eq!(parts.len(), 2);
        assert_eq!(parts[0], pid);
        assert_eq!(parts[1].len(), 32);
    }

    #[test]
    fn different_calls_produce_different_tokens() {
        let pid = "pair_test";
        let (t1, _) = generate_pairing_bearer(pid);
        let (t2, _) = generate_pairing_bearer(pid);
        assert_ne!(t1, t2);
    }

    #[test]
    fn malformed_token_no_dot_rejected() {
        assert!(!verify_pairing_bearer(
            "notokenwithdot",
            "somehash",
            "pair_x"
        ));
    }

    #[test]
    fn short_secret_rejected() {
        assert!(!verify_pairing_bearer(
            "pair_x.tooshort",
            "somehash",
            "pair_x"
        ));
    }

    #[test]
    fn non_crockford_secret_rejected() {
        // 32 chars but containing invalid Crockford chars (lowercase)
        assert!(!verify_pairing_bearer(
            "pair_x.abcdefghijklmnopqrstuvwxyz12",
            "somehash",
            "pair_x"
        ));
    }
}
