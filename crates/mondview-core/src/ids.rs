use crate::crockford::encode_bytes;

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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::crockford::ALPHABET;
    use std::collections::HashSet;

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
