import { describe, expect, it } from "vitest";
import { computePassphraseHash, defaultKdfParams, deriveContentKey } from "@/lib/crypto";

describe("crypto", () => {
  it("derives a 32 byte content key", async () => {
    const params = defaultKdfParams();
    const key = await deriveContentKey("correcthorsebatterystaple", params);
    expect(key).toHaveLength(32);
  });

  it("derives the same key for the same passphrase + params", async () => {
    const params = defaultKdfParams();
    const a = await deriveContentKey("correcthorsebatterystaple", params);
    const b = await deriveContentKey("correcthorsebatterystaple", params);
    expect(Array.from(a)).toEqual(Array.from(b));
  });

  it("derives different keys for different passphrases", async () => {
    const params = defaultKdfParams();
    const a = await deriveContentKey("passphrase-one-aaaa", params);
    const b = await deriveContentKey("passphrase-two-bbbb", params);
    expect(Array.from(a)).not.toEqual(Array.from(b));
  });

  it("derives different keys when the salt changes", async () => {
    const params1 = defaultKdfParams();
    const params2 = defaultKdfParams();
    expect(params1.salt).not.toBe(params2.salt);
    const a = await deriveContentKey("correcthorsebatterystaple", params1);
    const b = await deriveContentKey("correcthorsebatterystaple", params2);
    expect(Array.from(a)).not.toEqual(Array.from(b));
  });

  it("derives a passphrase hash distinct from the content key", async () => {
    const params = defaultKdfParams();
    const key = await deriveContentKey("correcthorsebatterystaple", params);
    const hash = await computePassphraseHash("correcthorsebatterystaple", params);
    const keyHex = Array.from(key)
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    expect(hash).not.toBe(keyHex);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("defaultKdfParams returns OWASP browser-friendly parameters", () => {
    const params = defaultKdfParams();
    expect(params.algorithm).toBe("argon2id");
    expect(params.v).toBe(19);
    expect(params.t).toBe(2);
    expect(params.m).toBe(19456);
    expect(params.p).toBe(1);
    expect(params.salt).toMatch(/^[A-Za-z0-9+/=]+$/);
  });
});
