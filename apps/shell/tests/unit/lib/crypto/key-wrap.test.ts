/**
 * The content key and its wraps. Parity with Rust is pinned by a vector file
 * both suites read: each side opens the other's wrap, and neither opens a
 * wrap under another account's AD.
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  adForKeyWrap,
  generateContentKey,
  unwrapContentKey,
  WrongPassphraseError,
  wrapContentKey,
} from "@/lib/crypto";

const vectors: {
  account_id: string;
  other_account_id: string;
  kek_hex: string;
  content_key_hex: string;
  ad_hex: string;
  rust_sealed: string;
  ts_sealed: string;
} = JSON.parse(
  readFileSync(resolve(process.cwd(), "../../fixtures/key-wrap-vectors.json"), "utf8"),
);

const unhex = (s: string) => Uint8Array.from(s.match(/../g) ?? [], (b) => Number.parseInt(b, 16));
const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

const kek = unhex(vectors.kek_hex);
const content = unhex(vectors.content_key_hex);

describe("key wraps", () => {
  it("builds the same AD as Rust", () => {
    expect(hex(adForKeyWrap(vectors.account_id))).toBe(vectors.ad_hex);
  });

  it("opens both the Rust-sealed and the browser-sealed vector", () => {
    for (const wrap of [vectors.rust_sealed, vectors.ts_sealed]) {
      expect(hex(unwrapContentKey(wrap, kek, vectors.account_id))).toBe(vectors.content_key_hex);
    }
  });

  it("refuses a wrap under another account's AD", () => {
    for (const wrap of [vectors.rust_sealed, vectors.ts_sealed]) {
      expect(() => unwrapContentKey(wrap, kek, vectors.other_account_id)).toThrow(
        WrongPassphraseError,
      );
    }
  });

  it("reports a wrong KEK as a wrong passphrase, not a crash", () => {
    const wrongKek = new Uint8Array(32).fill(7);
    expect(() => unwrapContentKey(vectors.rust_sealed, wrongKek, vectors.account_id)).toThrow(
      WrongPassphraseError,
    );
    expect(() => unwrapContentKey("not an envelope", kek, vectors.account_id)).toThrow(
      WrongPassphraseError,
    );
  });

  it("round-trips a fresh random key", () => {
    const key = generateContentKey();
    expect(key).toHaveLength(32);
    expect(hex(key)).not.toBe(hex(generateContentKey()));
    const wrap = wrapContentKey(key, kek, vectors.account_id);
    expect(hex(unwrapContentKey(wrap, kek, vectors.account_id))).toBe(hex(key));
    expect(hex(content)).toBe(vectors.content_key_hex);
  });

  it("refuses to wrap something that is not a 32 byte key", () => {
    expect(() => wrapContentKey(new Uint8Array(16), kek, vectors.account_id)).toThrow();
  });
});
