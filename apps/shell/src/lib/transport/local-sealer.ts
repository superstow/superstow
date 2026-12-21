/**
 * Seals small preferences for this browser's own storage, under the content key.
 *
 * Client-local like the drafts gateway, and sealed for the same reason: storage
 * can be read by the next person at this computer. The key arrives as a thunk so
 * this always reads the transport's current custody state and never holds a key
 * past a lock.
 */

import { adForLocalPrefs, decryptEnvelope, encryptEnvelope } from "@/lib/crypto";
import type { LocalSealer } from "./types";

const AD_NAME = "explorer";
const textDecoder = new TextDecoder();

export function createLocalSealer(
  getKey: () => Uint8Array | null,
  getAccountId: () => string | null = () => null,
): LocalSealer {
  return {
    accountId: () => (getKey() ? getAccountId() : null),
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
