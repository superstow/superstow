/**
 * Encrypted-envelope format. Every ciphertext blob in mondview shares the
 * same structure on the wire and at rest:
 *
 *   version    : 1 byte         (envelope format version; 0x01 for v1)
 *   nonce      : 24 bytes       (XChaCha20-Poly1305 nonce; random per encryption)
 *   ad_length  : 2 bytes        (length of associated-data, big-endian)
 *   ad         : N bytes        (authenticated but not encrypted; routing-visible)
 *   ciphertext : M bytes        (XChaCha20-Poly1305 output incl. 16-byte tag)
 *
 * The whole envelope is base64-encoded for transport in JSON.
 *
 * Associated data binds each ciphertext to its context (note id, op id,
 * etc.) and a per-blob-type tag. Tampering with the bound IDs — e.g.
 * replaying an old snapshot under a different note — fails the Poly1305
 * authentication check and `decryptEnvelope` throws.
 *
 * Library: `@noble/ciphers/chacha`'s `xchacha20poly1305`. Audited;
 * tree-shakes to ~3 KB gzipped. Encrypts in-process — no WASM, no
 * external worker.
 */

import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import { base64ToBytes, bytesToBase64 } from "./kdf";

const VERSION = 0x01;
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
  const nonce = new Uint8Array(NONCE_LENGTH);
  crypto.getRandomValues(nonce);
  const ciphertext = xchacha20poly1305(key, nonce, ad).encrypt(plainBytes);
  return bytesToBase64(serialise(VERSION, nonce, ad, ciphertext));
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
  let parsed: ParsedEnvelope;
  try {
    parsed = parse(base64ToBytes(envelopeB64));
  } catch (err) {
    if (err instanceof EnvelopeError) throw err;
    throw new EnvelopeError("malformed", "envelope not valid base64");
  }
  if (parsed.version !== VERSION) {
    throw new EnvelopeError(
      "version_mismatch",
      `envelope version ${parsed.version} not supported (expected ${VERSION})`,
    );
  }
  if (!constantTimeEqual(parsed.ad, expectedAd)) {
    throw new EnvelopeError("ad_mismatch", "envelope associated-data does not match expected");
  }
  try {
    return xchacha20poly1305(key, parsed.nonce, parsed.ad).decrypt(parsed.ciphertext);
  } catch {
    throw new EnvelopeError("decrypt_failed", "authenticated decryption failed");
  }
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

/* ─────────────────────── Associated-data constructors ─────────────────────── */

/**
 * Type tags from the encryption-envelope spec. One byte per blob type;
 * binds each ciphertext to its semantic role so cross-type replay attacks
 * (e.g. injecting an op payload where a snapshot is expected) fail.
 */
const TAG_SNAPSHOT = 0x01;
export const TAG_OP = 0x02;
// TAG_EMBEDDING     = 0x03;  wired with the embeddings surface
export const TAG_PROPOSAL = 0x04;
export const TAG_MCP_WRAPPED = 0x05;
// TAG_ACCOUNT       = 0x06;  wired when account-level secrets land
export const TAG_WORKING_COPY = 0x07;

/**
 * AD for a note snapshot. Binds the ciphertext to (note_id, head_op_id)
 * and the snapshot type tag so a server can't swap an old snapshot into
 * a new note's slot or replay a snapshot under a different head op
 * without the decrypt failing.
 *
 * Encoding: UTF-8(note_id) ‖ UTF-8(head_op_id) ‖ 0x01. The Rust server
 * implementation must mirror this byte-for-byte.
 */
export function adForSnapshot(noteId: string, headOpId: string): Uint8Array {
  const id = textEncoder.encode(noteId);
  const head = textEncoder.encode(headOpId);
  const out = new Uint8Array(id.length + head.length + 1);
  out.set(id, 0);
  out.set(head, id.length);
  out[id.length + head.length] = TAG_SNAPSHOT;
  return out;
}

/**
 * AD for an MCP-wrapped content key. Binds the wrapped envelope to
 * (account_id, type tag) so a server can't move one user's wrapped key
 * into another user's pairing slot without the unwrap failing.
 *
 * Encoding: UTF-8(account_id) ‖ 0x05. The Rust server implementation
 * must mirror this byte-for-byte when verifying or unwrapping.
 *
 * Pairing-id binding is deliberately omitted at this layer: the
 * pairing_id is server-generated and not known until after the request
 * lands. Tightening to include pairing_id is a backend-pass concern
 * (could be done with a two-call PATCH flow if the trade is worth it).
 */
/**
 * AD for a proposal body. Binds the encrypted body to
 * (proposal_id, pairing_id, type tag) so a server can't replay a
 * proposal payload under a different proposal slot or swap the
 * pairing-id provenance without the decrypt failing.
 *
 * Encoding: UTF-8(proposal_id) ‖ UTF-8(pairing_id) ‖ 0x04. The Rust
 * server implementation must mirror this byte-for-byte.
 */
export function adForProposal(proposalId: string, pairingId: string): Uint8Array {
  const pid = textEncoder.encode(proposalId);
  const pair = textEncoder.encode(pairingId);
  const out = new Uint8Array(pid.length + pair.length + 1);
  out.set(pid, 0);
  out.set(pair, pid.length);
  out[pid.length + pair.length] = TAG_PROPOSAL;
  return out;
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
  const id = textEncoder.encode(proposalId);
  const out = new Uint8Array(id.length + 1);
  out.set(id, 0);
  out[id.length] = TAG_OP;
  return out;
}

export function adForMcpWrappedKey(accountId: string): Uint8Array {
  const id = textEncoder.encode(accountId);
  const out = new Uint8Array(id.length + 1);
  out.set(id, 0);
  out[id.length] = TAG_MCP_WRAPPED;
  return out;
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
  const id = textEncoder.encode(proposalId);
  const out = new Uint8Array(id.length + 1);
  out.set(id, 0);
  out[id.length] = TAG_WORKING_COPY;
  return out;
}
