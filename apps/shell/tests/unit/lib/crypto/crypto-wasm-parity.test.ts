/**
 * Parity guard for the wasm crypto (remstow-crypto-wasm). Pins the exact
 * outputs the web app used to get from hash-wasm + @noble/ciphers, so a future
 * change to the Rust crate or the wasm build that would silently alter the
 * ciphertext/KDF format fails here instead of in production.
 *
 * Vectors are shared with the Rust `kdf`/`envelope` tests (salt 0x00..0x0f;
 * params t=2, m=19456, p=1), and must move with them: the derivation labels
 * are part of the input, so renaming them changes every derived key.
 */

import {
  computePassphraseHash,
  decryptEnvelope,
  deriveKek,
  encryptEnvelope,
} from "remstow-crypto-wasm";
import { describe, expect, it } from "vitest";

function toHex(b: Uint8Array): string {
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}

const SALT_B64 = "AAECAwQFBgcICQoLDA0ODw=="; // 0x00..0x0f
const KEY = new Uint8Array(Array.from({ length: 32 }, (_, i) => i)); // 0x00..0x1f
// The retired unprefixed snapshot AD, kept as fixed bytes: this pins the
// envelope, not an AD builder (those are pinned in `envelope.test.ts`).
const SNAPSHOT_AD = new TextEncoder().encode("note-001snap-001\x01");

describe("crypto wasm parity", () => {
  it("deriveKek matches the pinned hash-wasm vector", () => {
    const key = deriveKek("correcthorsebatterystaple", SALT_B64, 2, 19456, 1);
    expect(toHex(key)).toBe("d5242142629798ec1db8b3e52fe0c2c527b5710413d5f52dc21991df1bb9411c");
  });

  it("computePassphraseHash matches the pinned vector and differs from the content key", () => {
    const hash = computePassphraseHash("correcthorsebatterystaple", SALT_B64, 2, 19456, 1);
    expect(hash).toBe("26561552d7386c44b03f41d98c1dd58586e5d9e5f7fcd1ca2e662205d46a8e15");
  });

  it("decrypts a pinned cross-language envelope (fixed nonce, produced by the reference impls)", () => {
    const envelope =
      "Aaurq6urq6urq6urq6urq6urq6urq6urqwARbm90ZS0wMDFzbmFwLTAwMQEUQV/yI4egUEk+3S23dyEswospnQhqlFy8lNMC";
    expect(new TextDecoder().decode(decryptEnvelope(envelope, KEY, SNAPSHOT_AD))).toBe(
      "hello parity",
    );
  });

  it("round-trips an envelope with a random nonce", () => {
    const env = encryptEnvelope(new TextEncoder().encode("hello wasm"), KEY, SNAPSHOT_AD);
    expect(new TextDecoder().decode(decryptEnvelope(env, KEY, SNAPSHOT_AD))).toBe("hello wasm");
  });

  it("rejects a mismatched AD with the ad_mismatch code", () => {
    const env = encryptEnvelope(new TextEncoder().encode("secret"), KEY, SNAPSHOT_AD);
    const wrongAd = new TextEncoder().encode("note-001snap-002\x01");
    expect(() => decryptEnvelope(env, KEY, wrongAd)).toThrow("ad_mismatch");
  });
});
