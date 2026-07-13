/**
 * Parity guard for the wasm crypto (mondview-crypto-wasm). Pins the exact
 * outputs the web app used to get from hash-wasm + @noble/ciphers, so a future
 * change to the Rust crate or the wasm build that would silently alter the
 * ciphertext/KDF format fails here instead of in production.
 *
 * Vectors are shared with the Rust `kdf`/`envelope` tests (salt 0x00..0x0f;
 * params t=2, m=19456, p=1).
 */

import {
  computePassphraseHash,
  decryptEnvelope,
  deriveContentKey,
  encryptEnvelope,
} from "mondview-crypto-wasm";
import { describe, expect, it } from "vitest";

function toHex(b: Uint8Array): string {
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}

const SALT_B64 = "AAECAwQFBgcICQoLDA0ODw=="; // 0x00..0x0f
const KEY = new Uint8Array(Array.from({ length: 32 }, (_, i) => i)); // 0x00..0x1f
const SNAPSHOT_AD = new TextEncoder().encode("note-001snap-001\x01");

describe("crypto wasm parity", () => {
  it("deriveContentKey matches the pinned hash-wasm vector", () => {
    const key = deriveContentKey("correcthorsebatterystaple", SALT_B64, 2, 19456, 1);
    expect(toHex(key)).toBe("c4f2a5f80cbc09dad6d985c1e2920d9725abfc9f93a53feee7e1961344d1c7b0");
  });

  it("computePassphraseHash matches the pinned vector and differs from the content key", () => {
    const hash = computePassphraseHash("correcthorsebatterystaple", SALT_B64, 2, 19456, 1);
    expect(hash).toBe("468d783b71a717dc47fb100f74a2cf23f1c17cb80c7f41ae222f25d0aad83b42");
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
