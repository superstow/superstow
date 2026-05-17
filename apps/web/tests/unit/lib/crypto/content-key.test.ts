import { afterEach, describe, expect, it } from "vitest";
import { clearContentKey, getContentKey, setContentKey } from "@/lib/crypto/content-key";

afterEach(() => clearContentKey());

describe("content-key store", () => {
  it("starts as null", () => {
    expect(getContentKey()).toBeNull();
  });

  it("set then get returns the same bytes", () => {
    const key = new Uint8Array(32).fill(0x42);
    setContentKey(key);
    expect(Array.from(getContentKey()!)).toEqual(Array.from(key));
  });

  it("clear returns to null and zeroes the previous bytes", () => {
    const key = new Uint8Array(32).fill(0x42);
    setContentKey(key);
    clearContentKey();
    expect(getContentKey()).toBeNull();
    // The caller's reference is now zeroed in-place.
    expect(key.every((b) => b === 0)).toBe(true);
  });

  it("multiple sets replace cleanly", () => {
    const k1 = new Uint8Array(32).fill(1);
    const k2 = new Uint8Array(32).fill(2);
    setContentKey(k1);
    setContentKey(k2);
    expect(Array.from(getContentKey()!)).toEqual(Array.from(k2));
  });
});
