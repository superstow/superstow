/// Type tags matching the TypeScript `envelope.ts` constants.
/// One byte per blob type; prevents cross-type replay attacks.
/// The snapshot tag of the old layout, which joined its two ids with no
/// lengths. Retired, never reuse: a blob sealed under it must not open in a
/// new role.
#[cfg_attr(not(test), allow(dead_code))]
const TAG_SNAPSHOT_V1: u8 = 0x01;
const TAG_OP: u8 = 0x02;
const TAG_KEY_WRAP: u8 = 0x03;
/// The proposal tag of the old layout. Retired like 0x01.
#[cfg_attr(not(test), allow(dead_code))]
const TAG_PROPOSAL_V1: u8 = 0x04;
/// A pairing's copy of the content key (the old MCP wrap). Nothing seals under
/// it any more; reserved like 0x06.
#[cfg_attr(not(test), allow(dead_code))]
const TAG_MCP_WRAPPED: u8 = 0x05;
/// Retired with server-side embeddings. Reserved: a reused tag would let an old
/// blob authenticate in a new role, so it stays in the distinctness test below.
#[cfg_attr(not(test), allow(dead_code))]
const TAG_EMBEDDING: u8 = 0x06;
/// A review working copy sealed in the browser's own storage, in
/// `envelope.ts`. Like 0x0E it never reaches Rust; reserved here so it is not
/// reused.
#[cfg_attr(not(test), allow(dead_code))]
const TAG_WORKING_COPY: u8 = 0x07;
/// A pairing's wrapped shared key, replaced by the bridge wrap (0x0C). Nothing
/// seals under it any more; reserved like 0x06.
#[cfg_attr(not(test), allow(dead_code))]
const TAG_SHARED_KEY_WRAP: u8 = 0x08;
/// Retired with the hosted relay (its at-rest seal of pairing material).
/// Reserved like 0x06: never reuse it.
#[cfg_attr(not(test), allow(dead_code))]
const TAG_RELAY_AT_REST: u8 = 0x09;
const TAG_NOTE_META: u8 = 0x0A;
const TAG_VAULT_DOC: u8 = 0x0B;
const TAG_BRIDGE_WRAP: u8 = 0x0C;
const TAG_PROPOSAL_META: u8 = 0x0D;
/// Preferences sealed in the browser's own storage, in `envelope.ts`. They never
/// reach Rust, so this only keeps the tag from being reused for something else.
#[cfg_attr(not(test), allow(dead_code))]
const TAG_LOCAL_PREFS: u8 = 0x0E;
const TAG_SNAPSHOT: u8 = 0x0F;
const TAG_PROPOSAL: u8 = 0x10;
/// A note's unsaved text sealed in the browser's own storage, in `envelope.ts`.
/// Like 0x0E it never reaches Rust; reserved here so it is not reused.
#[cfg_attr(not(test), allow(dead_code))]
const TAG_NOTE_DRAFT: u8 = 0x11;
const TAG_MOVE_META: u8 = 0x12;
/// What undoes an accepted move, sealed by the browser under the content key,
/// in `envelope.ts`. It never reaches Rust; reserved here so it is not reused.
#[cfg_attr(not(test), allow(dead_code))]
const TAG_MOVE_UNDO: u8 = 0x13;

/// Append `u16_be(len) || bytes`. An id longer than 0xFFFF bytes saturates its
/// length, which is unreachable rather than ambiguous: the AD is then longer
/// than an envelope's AD limit, so nothing can be sealed or opened under it.
fn push_len_prefixed(out: &mut Vec<u8>, id: &str) {
    let len = u16::try_from(id.len()).unwrap_or(u16::MAX);
    out.extend_from_slice(&len.to_be_bytes());
    out.extend_from_slice(id.as_bytes());
}

/// AD for a note snapshot.
///
/// Binds the ciphertext to `(note_id, snapshot_id, type_tag=0x0F)` so that
/// an old snapshot cannot be replayed under a different note or snapshot ID
/// without the Poly1305 check failing.
///
/// Encoding: `u16_be(len) ‖ UTF-8(note_id) ‖ u16_be(len) ‖ UTF-8(snapshot_id) ‖ 0x0F`
///
/// Each id carries its length, because ids are not fixed length: the browser,
/// the bridge and the server's validation all allow different shapes. Without
/// the lengths, `("ab", "cd")` and `("a", "bcd")` were the same bytes, and a
/// server could move characters from a snapshot id onto the note id and have
/// a body open as another note.
pub fn ad_for_snapshot(note_id: &str, snapshot_id: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(note_id.len() + snapshot_id.len() + 5);
    push_len_prefixed(&mut out, note_id);
    push_len_prefixed(&mut out, snapshot_id);
    out.push(TAG_SNAPSHOT);
    out
}

/// AD for an op carried inside a proposal-accept request.
///
/// Encoding: `UTF-8(proposal_id) ‖ 0x02`
///
/// Single-field encoding — no collision risk.
pub fn ad_for_op_under_proposal(proposal_id: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(proposal_id.len() + 1);
    out.extend_from_slice(proposal_id.as_bytes());
    out.push(TAG_OP);
    out
}

/// AD for the account's wrapped content key.
///
/// Binds the wrap to `(account_id, type_tag=0x03)`, so a wrap cannot be replayed
/// into another account's slot.
///
/// Encoding: `UTF-8(account_id) ‖ 0x03`
///
/// Single-field encoding — no collision risk.
///
/// `0x03` was left unassigned deliberately: it was considered for a title AD and
/// rejected when titles stayed path-derived, so this claims a value that a
/// decision had already freed rather than one nobody had thought about.
pub fn ad_for_key_wrap(account_id: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(account_id.len() + 1);
    out.extend_from_slice(account_id.as_bytes());
    out.push(TAG_KEY_WRAP);
    out
}

/// AD for a proposal body.
///
/// Binds the encrypted body to `(proposal_id, pairing_id, type_tag=0x10)`.
///
/// Encoding: `u16_be(len) ‖ UTF-8(proposal_id) ‖ u16_be(len) ‖ UTF-8(pairing_id) ‖ 0x10`
///
/// Length-prefixed for the same reason as [`ad_for_snapshot`].
pub fn ad_for_proposal(proposal_id: &str, pairing_id: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(proposal_id.len() + pairing_id.len() + 5);
    push_len_prefixed(&mut out, proposal_id);
    push_len_prefixed(&mut out, pairing_id);
    out.push(TAG_PROPOSAL);
    out
}

/// AD for a note's sealed metadata: its path, frontmatter and structure.
///
/// Binds the blob to `(note_id, type_tag=0x0A)`, so the server cannot move one
/// note's title onto another note's row and have it open.
///
/// Encoding: `UTF-8(note_id) ‖ 0x0A`
///
/// Not bound: a version. A server can still serve an older blob for the same
/// note (a rollback), which shows the user an older title rather than a
/// forged one.
pub fn ad_for_note_meta(note_id: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(note_id.len() + 1);
    out.extend_from_slice(note_id.as_bytes());
    out.push(TAG_NOTE_META);
    out
}

/// AD for one of an account's sealed vault documents (the declared folders,
/// the access rules, the rules for bridges, the bridges).
///
/// Binds the blob to `(name, version, type_tag=0x0B)`, so the folder list cannot
/// be served in the rules' slot, and an old copy cannot be served under a newer
/// number. The version is the server's for that document. The account is not
/// bound: every account has its own content key, so another account's document
/// does not open anyway.
///
/// Encoding: `UTF-8(name) ‖ u32 version, big-endian ‖ 0x0B`
pub fn ad_for_vault_doc(name: &str, version: u32) -> Vec<u8> {
    let mut out = Vec::with_capacity(name.len() + 5);
    out.extend_from_slice(name.as_bytes());
    out.extend_from_slice(&version.to_be_bytes());
    out.push(TAG_VAULT_DOC);
    out
}

/// AD for the shared key sealed to one bridge.
///
/// Binds the wrap to `(account_id, shared key version, type_tag=0x0C)`, so a
/// server cannot hand a bridge another account's wrap, or an old version's
/// wrap as the current one, without it failing to open. The version is a
/// fixed four bytes (big-endian) between the one variable field and the tag,
/// so the layout stays unambiguous.
///
/// Encoding: `UTF-8(account_id) ‖ u32_be(version) ‖ 0x0C`
pub fn ad_for_bridge_wrap(account_id: &str, version: u32) -> Vec<u8> {
    let mut out = Vec::with_capacity(account_id.len() + 5);
    out.extend_from_slice(account_id.as_bytes());
    out.extend_from_slice(&version.to_be_bytes());
    out.push(TAG_BRIDGE_WRAP);
    out
}

/// AD for a proposal's sealed metadata (its path, frontmatter and summary).
///
/// Encoding: `UTF-8(proposal_id) ‖ 0x0D`
pub fn ad_for_proposal_meta(proposal_id: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(proposal_id.len() + 1);
    out.extend_from_slice(proposal_id.as_bytes());
    out.push(TAG_PROPOSAL_META);
    out
}

/// AD for the sealed metadata of a proposal to move a note (the paths it is
/// between, and the summary).
///
/// A tag of its own rather than [`ad_for_proposal_meta`]'s, so that neither can
/// pass for the other: a server cannot have a move read as an edit, and an app
/// from before moves finds a proposal it cannot open, which it never accepts,
/// rather than an edit that replaces the note's text.
///
/// Encoding: `UTF-8(proposal_id)`, then the byte `0x12`
pub fn ad_for_move_meta(proposal_id: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(proposal_id.len() + 1);
    out.extend_from_slice(proposal_id.as_bytes());
    out.push(TAG_MOVE_META);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    // ── Layout tests ──────────────────────────────────────────────────────

    /// Pinned in the web suite too (`envelope.test.ts`), which reaches these
    /// builders through the wasm build.
    #[test]
    fn snapshot_ad_layout() {
        assert_eq!(
            hex::encode(ad_for_snapshot("ab", "cd")),
            "00026162000263640f"
        );
        assert_eq!(
            hex::encode(ad_for_snapshot("a", "bcd")),
            "00016100036263640f"
        );
        assert_eq!(hex::encode(ad_for_snapshot("", "")), "000000000f");
        // Lengths count UTF-8 bytes: the e-acute is two.
        assert_eq!(
            hex::encode(ad_for_snapshot("note_\u{e9}", "s")),
            "00076e6f74655fc3a90001730f"
        );
    }

    /// Pins the bytes against `adForKeyWrap` in the web client.
    #[test]
    fn key_wrap_ad_layout() {
        let ad = ad_for_key_wrap("ACRN-0001");
        assert_eq!(ad, b"ACRN-0001\x03".as_ref());
    }

    /// Every tag must be distinct, or two record types could be replayed into
    /// each other's slots.
    #[test]
    fn every_domain_tag_is_distinct() {
        let tags = [
            TAG_SNAPSHOT_V1,
            TAG_OP,
            TAG_KEY_WRAP,
            TAG_PROPOSAL_V1,
            TAG_MCP_WRAPPED,
            TAG_EMBEDDING,
            TAG_WORKING_COPY,
            TAG_SHARED_KEY_WRAP,
            TAG_RELAY_AT_REST,
            TAG_NOTE_META,
            TAG_VAULT_DOC,
            TAG_BRIDGE_WRAP,
            TAG_PROPOSAL_META,
            TAG_LOCAL_PREFS,
            TAG_SNAPSHOT,
            TAG_PROPOSAL,
            TAG_NOTE_DRAFT,
            TAG_MOVE_META,
            TAG_MOVE_UNDO,
        ];
        let mut seen = tags.to_vec();
        seen.sort_unstable();
        seen.dedup();
        assert_eq!(seen.len(), tags.len(), "domain tags must be unique");
    }

    /// Pins the bytes against `adForNoteMeta` in the web client.
    #[test]
    fn note_meta_ad_layout() {
        let ad = ad_for_note_meta("note_0011");
        assert_eq!(ad, b"note_0011\x0a".as_ref());
    }

    /// Pins the bytes against `adForVaultDoc` in the web client.
    #[test]
    fn vault_doc_ad_layout() {
        let ad = ad_for_vault_doc("folders", 2);
        assert_eq!(ad, b"folders\x00\x00\x00\x02\x0b".as_ref());
    }

    /// Pins the bytes against `adForBridgeWrap` in the web client.
    #[test]
    fn bridge_wrap_ad_layout() {
        let ad = ad_for_bridge_wrap("ACRN-0001", 2);
        assert_eq!(ad, b"ACRN-0001\x00\x00\x00\x02\x0c".as_ref());
    }

    #[test]
    fn proposal_meta_ad_layout() {
        assert_eq!(ad_for_proposal_meta("prop-001"), b"prop-001\x0d".as_ref());
        assert_eq!(ad_for_move_meta("prop-001"), b"prop-001\x12".as_ref());
    }

    #[test]
    fn op_under_proposal_ad_layout() {
        let ad = ad_for_op_under_proposal("prop-001");
        assert_eq!(ad, b"prop-001\x02".as_ref());
    }

    #[test]
    fn proposal_ad_layout() {
        assert_eq!(
            hex::encode(ad_for_proposal("ab", "cd")),
            "000261620002636410"
        );
        assert_eq!(
            hex::encode(ad_for_proposal(
                "prop_0123456789ABCDEF",
                "pair_GHJKMNPQRSTVWXYZ"
            )),
            "001570726f705f303132333435363738394142434445460015706169725f47484a4b4d4e5051525354565758595a10"
        );
    }

    // ── Cross-type isolation ──────────────────────────────────────────────

    /// The constructors must produce distinct bytes even when fed the same raw
    /// string, because their type tags differ.
    #[test]
    fn cross_type_tags_are_distinct() {
        let snap = ad_for_snapshot("x", "y");
        let op = ad_for_op_under_proposal("xy");
        let prop = ad_for_proposal("x", "y");

        // Type tags make snapshot vs proposal distinct despite equal payload.
        assert_ne!(snap, prop);
        // Single-field constructors with equal combined strings still differ.
        assert_ne!(op, ad_for_key_wrap("xy"));
        // Snapshot vs op differ.
        assert_ne!(snap, op);
    }

    // ── Where one id ends ─────────────────────────────────────────────────

    /// Moving characters from one id to the other must change the bytes, or a
    /// body would open under a note id that absorbed part of its snapshot id.
    #[test]
    fn a_split_moved_between_the_ids_changes_the_ad() {
        assert_ne!(ad_for_snapshot("ab", "cd"), ad_for_snapshot("a", "bcd"));
        assert_ne!(ad_for_proposal("ab", "cd"), ad_for_proposal("a", "bcd"));
    }

    /// No fallback: a body sealed under the old, unprefixed bytes does not
    /// open under the new ones, for either builder.
    #[test]
    fn a_blob_sealed_under_the_old_layout_does_not_open() {
        use crate::envelope::{decrypt_envelope, encrypt_envelope, EnvelopeError};
        let key = [0x22u8; 32];
        let old_snap = encrypt_envelope(b"body", &key, b"note-001snap-001\x01").unwrap();
        let old_prop = encrypt_envelope(b"body", &key, b"prop-001pair-001\x04").unwrap();
        assert!(matches!(
            decrypt_envelope(&old_snap, &key, &ad_for_snapshot("note-001", "snap-001")),
            Err(EnvelopeError::AdMismatch)
        ));
        assert!(matches!(
            decrypt_envelope(&old_prop, &key, &ad_for_proposal("prop-001", "pair-001")),
            Err(EnvelopeError::AdMismatch)
        ));
    }
}
