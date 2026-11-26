/**
 * How long an envelope is once sealed and encoded, without sealing it. The
 * layout is the one `envelope.ts` documents: a version byte, a 24 byte nonce,
 * a 2 byte length and the associated data, then the ciphertext with its 16
 * byte tag, all in padded base64. A test holds this to the real envelope.
 *
 * Kept apart from `envelope.ts` so a pure planner can size a note without
 * loading the cipher.
 */

const VERSION_BYTES = 1;
const NONCE_BYTES = 24;
const AD_LENGTH_BYTES = 2;
const TAG_BYTES = 16;

/** Bytes an envelope adds to its plaintext, besides the associated data. */
const FIXED_OVERHEAD = VERSION_BYTES + NONCE_BYTES + AD_LENGTH_BYTES + TAG_BYTES;

/** The encoded length of an envelope sealing `plainBytes` with `adBytes` of
 *  associated data: what the server counts against its limits. */
export function sealedLength(plainBytes: number, adBytes: number): number {
  return 4 * Math.ceil((FIXED_OVERHEAD + adBytes + plainBytes) / 3);
}

/** The most plaintext bytes whose envelope stays within `maxEncoded`. */
export function maxPlainBytes(maxEncoded: number, adBytes: number): number {
  return Math.max(0, Math.floor(maxEncoded / 4) * 3 - FIXED_OVERHEAD - adBytes);
}
