/**
 * Encrypted-envelope format. Every ciphertext blob in superstow shares the
 * same structure on the wire and at rest:
 *
 *   version    : 1 byte         (envelope format version; 0x01 for v1)
 *   nonce      : 24 bytes       (XChaCha20-Poly1305 nonce; random per encryption)
 *   ad_length  : 2 bytes        (length of associated-data, big-endian)
 *   ad         : N bytes        (authenticated but not encrypted; routing-visible)
 *   ciphertext : M bytes        (XChaCha20-Poly1305 output incl. the 16 byte tag)
 *
 * The whole envelope is base64-encoded for transport in JSON.
 *
 * Associated data binds each ciphertext to its context (note id, op id,
 * etc.) and a per-blob-type tag. Tampering with the bound IDs — e.g.
 * replaying an old snapshot under a different note — fails the Poly1305
 * authentication check and `decryptEnvelope` throws.
 *
 * Cipher: XChaCha20Poly1305 from `superstow-crypto` (Rust), run in the
 * browser via its wasm build so the client and server share one
 * implementation and emit byte-identical envelopes. The wasm build owns the
 * nonce, serialisation, and the constant-time AD check; the helpers below
 * (`serialise`/`parse`/`EnvelopeError`) remain for callers that inspect the
 * wire format.
 */

import {
  adForProposal as wasmAdForProposal,
  adForSnapshot as wasmAdForSnapshot,
  decryptEnvelope as wasmDecryptEnvelope,
  encryptEnvelope as wasmEncryptEnvelope,
} from "superstow-crypto-wasm";

const NONCE_LENGTH = 24;
const VERSION_OFFSET = 0;
const NONCE_OFFSET = 1;
const AD_LENGTH_OFFSET = 1 + NONCE_LENGTH;
const AD_OFFSET = AD_LENGTH_OFFSET + 2;
const MAX_AD_LENGTH = 0xffff; // 2-byte length field

export type EnvelopeErrorCode = "version_mismatch" | "ad_mismatch" | "decrypt_failed" | "malformed";

export class EnvelopeError extends Error {
  readonly code: EnvelopeErrorCode;
  constructor(code: EnvelopeErrorCode, message: string) {
    super(message);
    this.name = "EnvelopeError";
    this.code = code;
  }
}

const textEncoder = new TextEncoder();

/* ─────────────────────── Serialise / parse ─────────────────────── */

export type ParsedEnvelope = {
  readonly version: number;
  readonly nonce: Uint8Array;
  readonly ad: Uint8Array;
  readonly ciphertext: Uint8Array;
};

export function serialise(
  version: number,
  nonce: Uint8Array,
  ad: Uint8Array,
  ciphertext: Uint8Array,
): Uint8Array {
  if (nonce.length !== NONCE_LENGTH) {
    throw new EnvelopeError(
      "malformed",
      `nonce must be ${NONCE_LENGTH} bytes, got ${nonce.length}`,
    );
  }
  if (ad.length > MAX_AD_LENGTH) {
    throw new EnvelopeError("malformed", `ad length ${ad.length} exceeds ${MAX_AD_LENGTH}`);
  }
  const out = new Uint8Array(AD_OFFSET + ad.length + ciphertext.length);
  out[VERSION_OFFSET] = version;
  out.set(nonce, NONCE_OFFSET);
  new DataView(out.buffer, out.byteOffset).setUint16(AD_LENGTH_OFFSET, ad.length, false);
  out.set(ad, AD_OFFSET);
  out.set(ciphertext, AD_OFFSET + ad.length);
  return out;
}

export function parse(bytes: Uint8Array): ParsedEnvelope {
  if (bytes.length < AD_OFFSET) {
    throw new EnvelopeError("malformed", "envelope too short for header");
  }
  const version = bytes[VERSION_OFFSET]!;
  const adLength = new DataView(bytes.buffer, bytes.byteOffset).getUint16(AD_LENGTH_OFFSET, false);
  const adEnd = AD_OFFSET + adLength;
  if (bytes.length < adEnd) {
    throw new EnvelopeError("malformed", "envelope shorter than declared ad length");
  }
  // `.slice()` rather than `.subarray()` so callers receive owning
  // copies — preventing accidental mutation of the parsed buffer through
  // the returned views.
  const nonce = bytes.slice(NONCE_OFFSET, NONCE_OFFSET + NONCE_LENGTH);
  const ad = bytes.slice(AD_OFFSET, adEnd);
  const ciphertext = bytes.slice(adEnd);
  return { version, nonce, ad, ciphertext };
}

/* ─────────────────────── Encrypt / decrypt ─────────────────────── */

/**
 * Encrypt plaintext under `key` with the given associated data. Returns
 * a base64-encoded envelope.
 */
export function encryptEnvelope(
  plaintext: Uint8Array | string,
  key: Uint8Array,
  ad: Uint8Array,
): string {
  const plainBytes = typeof plaintext === "string" ? textEncoder.encode(plaintext) : plaintext;
  try {
    return wasmEncryptEnvelope(plainBytes, key, ad);
  } catch (err) {
    throw new EnvelopeError("malformed", err instanceof Error ? err.message : "encrypt failed");
  }
}

/**
 * Decrypt a base64-encoded envelope under `key`. The caller's
 * `expectedAd` must match the AD bound at encryption time exactly; any
 * mismatch fails Poly1305 authentication and surfaces as
 * `decrypt_failed`. Version mismatch surfaces separately so callers can
 * distinguish "wrong format era" from "wrong key/content."
 */
export function decryptEnvelope(
  envelopeB64: string,
  key: Uint8Array,
  expectedAd: Uint8Array,
): Uint8Array {
  try {
    return wasmDecryptEnvelope(envelopeB64, key, expectedAd);
  } catch (err) {
    // The wasm layer throws with the EnvelopeErrorCode as its message.
    const message = err instanceof Error ? err.message : "";
    const code: EnvelopeErrorCode = isEnvelopeErrorCode(message) ? message : "malformed";
    throw new EnvelopeError(code, message || "authenticated decryption failed");
  }
}

function isEnvelopeErrorCode(value: string): value is EnvelopeErrorCode {
  return (
    value === "version_mismatch" ||
    value === "ad_mismatch" ||
    value === "decrypt_failed" ||
    value === "malformed"
  );
}

/* ─────────────────────── Associated-data constructors ─────────────────────── */

/**
 * Type tags from the encryption-envelope spec. One byte per blob type;
 * binds each ciphertext to its semantic role so cross-type replay attacks
 * (e.g. injecting an op payload where a snapshot is expected) fail.
 */
// TAG_SNAPSHOT_V1   = 0x01;  retired with the unprefixed snapshot AD; never reuse
export const TAG_OP = 0x02;
export const TAG_KEY_WRAP = 0x03; // the account's wrapped content key
// TAG_PROPOSAL_V1   = 0x04;  retired with the unprefixed proposal AD; never reuse
// TAG_MCP_WRAPPED   = 0x05;  retired with a pairing's wrapped content key; never reuse
// TAG_EMBEDDING     = 0x06;  retired with server-side embeddings; never reuse
export const TAG_WORKING_COPY = 0x07;
// TAG_SHARED_KEY_WRAP = 0x08;  retired for the bridge wrap (0x0C); never reuse
// TAG_RELAY_AT_REST   = 0x09;  retired with the hosted relay; never reuse
export const TAG_NOTE_META = 0x0a;
export const TAG_VAULT_DOC = 0x0b;
// TAG_BRIDGE_WRAP   = 0x0c;  a bridge's wrapped shared key; `crypto/bridge.ts`
export const TAG_PROPOSAL_META = 0x0d; // a proposal's sealed metadata; `crypto/bridge.ts`
export const TAG_LOCAL_PREFS = 0x0e;
// TAG_SNAPSHOT      = 0x0f;  a note snapshot; built in Rust, `adForSnapshot`
// TAG_PROPOSAL      = 0x10;  a proposal body; built in Rust, `adForProposal`
export const TAG_NOTE_DRAFT = 0x11;
export const TAG_MOVE_META = 0x12;
export const TAG_MOVE_UNDO = 0x13;

/** UTF-8(value) followed by one tag byte: the layout of every single-field AD. */
export function taggedAd(value: string, tag: number): Uint8Array {
  const bytes = textEncoder.encode(value);
  const out = new Uint8Array(bytes.length + 1);
  out.set(bytes, 0);
  out[bytes.length] = tag;
  return out;
}

/**
 * AD for a note's sealed metadata (path, frontmatter, structure). Binds it to
 * the note, so the server cannot move one note's title onto another's row.
 *
 * Encoding: UTF-8(note_id) ‖ 0x0A. Mirrors Rust's `ad_for_note_meta`.
 */
export function adForNoteMeta(noteId: string): Uint8Array {
  return taggedAd(noteId, TAG_NOTE_META);
}

/**
 * AD for one of the account's sealed documents (the folder list, the access
 * rules, the rules for bridges, the bridges). Binds it to its name, so one cannot
 * be served in the other's slot, and to the server's version of it, so an old copy
 * cannot be served under a newer number: under its own number the device record
 * refuses it. Sealed for the version the write will make, `expected_version + 1`.
 *
 * Encoding: UTF-8(name) ‖ u32 version, big-endian ‖ 0x0B. Mirrors Rust's
 * `ad_for_vault_doc`.
 */
export function adForVaultDoc(name: string, version: number): Uint8Array {
  if (!Number.isInteger(version) || version < 0 || version > 0xffffffff) {
    throw new EnvelopeError("decrypt_failed", "that is not a version a document could have");
  }
  const head = textEncoder.encode(name);
  const out = new Uint8Array(head.length + 5);
  out.set(head);
  new DataView(out.buffer).setUint32(head.length, version);
  out[head.length + 4] = TAG_VAULT_DOC;
  return out;
}

/**
 * AD for preferences sealed in this browser's own storage (the explorer's open
 * folders and bookmarks). Binds them to their name and role.
 *
 * Encoding: UTF-8(name) ‖ 0x0E. This blob never reaches the server, so there is
 * no Rust mirror; Rust only reserves the tag.
 */
export function adForLocalPrefs(name: string): Uint8Array {
  return taggedAd(name, TAG_LOCAL_PREFS);
}

/**
 * AD for a note snapshot. Binds the ciphertext to (note_id, snapshot_id) and the
 * snapshot type tag, so a server cannot swap an old snapshot into another note's
 * slot without the decrypt failing.
 *
 * Encoding: u16_be(len) ‖ UTF-8(note_id) ‖ u16_be(len) ‖ UTF-8(snapshot_id) ‖ 0x0F.
 * Built by Rust's `ad_for_snapshot` through the wasm build, so the bridge and the
 * browser share one implementation.
 */
export function adForSnapshot(noteId: string, snapshotId: string): Uint8Array {
  return wasmAdForSnapshot(noteId, snapshotId);
}

/**
 * AD for a proposal body. Binds it to (proposal_id, pairing_id) and the proposal
 * type tag, so a server cannot replay a body under another proposal or bridge.
 *
 * Encoding: u16_be(len) ‖ UTF-8(proposal_id) ‖ u16_be(len) ‖ UTF-8(pairing_id) ‖
 * 0x10. Built by Rust's `ad_for_proposal` through the wasm build.
 */
export function adForProposal(proposalId: string, pairingId: string): Uint8Array {
  return wasmAdForProposal(proposalId, pairingId);
}

/**
 * AD for an op carried inside a proposal-accept request (the edit-first
 * flow). Binds the op envelope to (proposal_id, type tag) so a server
 * can't move one proposal's edited op into another proposal's accept
 * slot without the unwrap failing.
 *
 * Encoding: UTF-8(proposal_id) ‖ 0x02. The Rust server implementation
 * must mirror this byte-for-byte when validating accept-with-edits.
 */
export function adForOpUnderProposal(proposalId: string): Uint8Array {
  return taggedAd(proposalId, TAG_OP);
}

/**
 * AD for the account's wrapped content key. Binds the wrap to its account,
 * so a wrap copied onto another account's row fails to open there.
 *
 * Encoding: UTF-8(account_id) ‖ 0x03. Mirrors Rust's `ad_for_key_wrap`
 * byte-for-byte.
 */
export function adForKeyWrap(accountId: string): Uint8Array {
  return taggedAd(accountId, TAG_KEY_WRAP);
}

/**
 * AD for a review working copy persisted client-side (IndexedDB). Binds
 * the encrypted draft to (proposal_id, type tag) so a record can't be
 * read under a different proposal's slot and so a blob of another type
 * can't be replayed into the working-copy store.
 *
 * Encoding: UTF-8(proposal_id) ‖ 0x07. This blob never reaches the
 * server — it lives only in the browser's IndexedDB, encrypted under the
 * content key the client already holds — so there is no Rust mirror to
 * keep in sync.
 */
export function adForWorkingCopy(proposalId: string): Uint8Array {
  return taggedAd(proposalId, TAG_WORKING_COPY);
}

/**
 * AD for a note's unsaved text kept in this browser's own storage. Binds it to
 * its note, under a tag of its own, so it never opens as another note's, as a
 * review working copy or as the note itself, nor any of those as it.
 *
 * Encoding: UTF-8(note_id) ‖ 0x11. This blob never reaches the server, so there
 * is no Rust mirror; Rust only reserves the tag.
 */
export function adForNoteDraft(noteId: string): Uint8Array {
  return taggedAd(noteId, TAG_NOTE_DRAFT);
}

/**
 * AD for the sealed metadata of a proposal to move a note. A tag of its own, so
 * a move never opens as an edit nor an edit as a move, whatever the server says.
 *
 * Encoding: UTF-8(proposal_id), then the byte 0x12. Mirrors Rust's `ad_for_move_meta`.
 */
export function adForMoveMeta(proposalId: string): Uint8Array {
  return taggedAd(proposalId, TAG_MOVE_META);
}

/**
 * AD for what undoes an accepted move: the paths it was between, sealed under
 * the content key and kept with the proposal.
 *
 * Encoding: UTF-8(proposal_id), then the byte 0x13. No bridge reads one, so there is no Rust
 * mirror; Rust only reserves the tag.
 */
export function adForMoveUndo(proposalId: string): Uint8Array {
  return taggedAd(proposalId, TAG_MOVE_UNDO);
}
