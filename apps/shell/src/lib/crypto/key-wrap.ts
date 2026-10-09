/**
 * The account's content key, and the wraps ("doors") that keep it.
 *
 * The content key is 32 random bytes that seal every note. It is never
 * derived from the passphrase: the passphrase derives a key-encryption key
 * (KEK, `deriveKek`), and the KEK seals the content key into a wrap the
 * server stores and cannot open. That indirection is what lets the
 * passphrase change without re-encrypting a single note, and lets an
 * account have more than one way in.
 *
 * A wrap is an ordinary envelope over the 32 key bytes, with AD bound to the
 * account (`adForKeyWrap`), byte-identical to what the desktop app seals in
 * Rust.
 */

import { adForKeyWrap, decryptEnvelope, encryptEnvelope } from "./envelope";

const CONTENT_KEY_BYTES = 32;

/** The passphrase did not open the wrap. Never a crash, never a fresh key. */
export class WrongPassphraseError extends Error {
  constructor() {
    super("the passphrase did not open this account's key");
    this.name = "WrongPassphraseError";
  }
}

/** A new random content key, for an account that has none yet. */
export function generateContentKey(): Uint8Array {
  const key = new Uint8Array(CONTENT_KEY_BYTES);
  crypto.getRandomValues(key);
  return key;
}

/** Seal the content key under a KEK, bound to the account. */
export function wrapContentKey(contentKey: Uint8Array, kek: Uint8Array, accountId: string): string {
  if (contentKey.length !== CONTENT_KEY_BYTES) {
    throw new Error("a content key is 32 bytes");
  }
  // An all-zero key is what a zeroed (locked) buffer looks like. Wrapping one
  // would store a door onto a key everyone knows; refuse it outright.
  if (contentKey.every((b) => b === 0)) {
    throw new Error("refusing to wrap an all-zero key");
  }
  return encryptEnvelope(contentKey, kek, adForKeyWrap(accountId));
}

/**
 * Open a wrap. Any failure (wrong passphrase, a wrap moved from another
 * account, a tampered blob) surfaces as {@link WrongPassphraseError}: the
 * user can only act on "that passphrase did not work", and distinguishing
 * the cases would tell a server probing wraps which one it hit.
 */
export function unwrapContentKey(wrapped: string, kek: Uint8Array, accountId: string): Uint8Array {
  let key: Uint8Array;
  try {
    key = decryptEnvelope(wrapped, kek, adForKeyWrap(accountId));
  } catch {
    throw new WrongPassphraseError();
  }
  if (key.length !== CONTENT_KEY_BYTES) {
    key.fill(0);
    throw new WrongPassphraseError();
  }
  return key;
}
