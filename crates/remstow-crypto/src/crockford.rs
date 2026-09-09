use rand::RngCore;

/// Crockford base32 alphabet (uppercase, 32 symbols).
///
/// Each raw byte maps uniformly via `b % 32`: because 256 = 8 × 32,
/// every output symbol has exactly 8 preimages, giving a perfectly
/// flat distribution.
pub(crate) const ALPHABET: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/// Return a string of `n` random Crockford base32 characters.
pub(crate) fn encode_bytes(n: usize) -> String {
    let mut buf = vec![0u8; n];
    rand::thread_rng().fill_bytes(&mut buf);
    buf.iter()
        .map(|b| ALPHABET[(b % 32) as usize] as char)
        .collect()
}

/// Encode `n` Crockford characters from arbitrary bytes.
///
/// Same mapping as [`encode_bytes`], over bytes the caller supplies rather than
/// random ones, so a value can be derived deterministically from content.
pub(crate) fn encode_from(bytes: &[u8], n: usize) -> String {
    bytes
        .iter()
        .cycle()
        .take(n)
        .map(|b| ALPHABET[(b % 32) as usize] as char)
        .collect()
}
