/**
 * Seals small preferences for this browser's own storage, under the content key.
 *
 * Client-local like the drafts gateway, and sealed for the same reason: storage
 * can be read by the next person at this computer. The key arrives as a thunk so
 * this always reads the transport's current custody state and never holds a key
 * past a lock.
 */

import { adForLocalPrefs, bytesToBase64, decryptEnvelope, encryptEnvelope } from "@/lib/crypto";
import type { LocalSealer } from "./types";

const AD_NAME = "explorer";
const textDecoder = new TextDecoder();
const textEncoder = new TextEncoder();
const SLOT_INFO = textEncoder.encode("superstow local prefs slot v1");

/**
 * Where `accountId`'s preferences sit in this browser's storage: an HMAC of the
 * account id under a key derived from its content key. Storage then holds no
 * account id, which is the account's sign-in number, and only that account,
 * unlocked, can find its own entry. Null where WebCrypto cannot do it.
 */
export async function prefsSlotFor(
  contentKey: Uint8Array,
  accountId: string,
): Promise<string | null> {
  try {
    const base = await crypto.subtle.importKey(
      "raw",
      contentKey as Uint8Array<ArrayBuffer>,
      "HKDF",
      false,
      ["deriveKey"],
    );
    const macKey = await crypto.subtle.deriveKey(
      { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: SLOT_INFO },
      base,
      { name: "HMAC", hash: "SHA-256", length: 256 },
      false,
      ["sign"],
    );
    const mac = await crypto.subtle.sign("HMAC", macKey, textEncoder.encode(accountId));
    return bytesToBase64(new Uint8Array(mac));
  } catch {
    return null;
  }
}

export function createLocalSealer(
  getKey: () => Uint8Array | null,
  getSlot: () => string | null = () => null,
): LocalSealer {
  return {
    slot: () => (getKey() ? getSlot() : null),
    seal(plaintext) {
      const key = getKey();
      return key ? encryptEnvelope(plaintext, key, adForLocalPrefs(AD_NAME)) : null;
    },
    open(sealed) {
      const key = getKey();
      if (!key) return null;
      try {
        return textDecoder.decode(decryptEnvelope(sealed, key, adForLocalPrefs(AD_NAME)));
      } catch {
        // Another account's on this browser, or damaged: nothing this key can read.
        return null;
      }
    },
  };
}
