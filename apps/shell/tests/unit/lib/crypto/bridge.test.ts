import { describe, expect, it } from "vitest";
import {
  adForProposalMeta,
  decodePublicKey,
  fingerprintOf,
  sealSharedKeyForBridge,
  sharedKeyFor,
} from "@/lib/crypto";

describe("bridge crypto", () => {
  // The same vectors the Rust tests pin: a fingerprint and the v2 shared key
  // were computed independently there, so a drift on either side fails here.
  it("matches the Rust fingerprint vector", () => {
    expect(fingerprintOf(new Uint8Array(32).fill(0x11))).toBe("Y29G8-85TPX");
  });

  it("derives shared key versions exactly as Rust does", () => {
    const content = new Uint8Array(32).fill(0x2a);
    const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
    expect(hex(sharedKeyFor(content, 1))).toBe(
      "c4453d798f39bb851daade5a1ebcb1ffe4b3fa38f12367ae9c4882c2bedbd49b",
    );
    expect(hex(sharedKeyFor(content, 2))).toBe(
      "5fd8a5dda36b2feb6d205cf00d92cd4cf6028563f9672a697803b978a666c8a7",
    );
    expect(() => sharedKeyFor(content, 0)).toThrow();
  });

  it("lays out the proposal-meta AD as Rust does", () => {
    expect(Array.from(adForProposalMeta("prop-001")).at(-1)).toBe(0x0d);
  });

  it("seals to a public key, and refuses a low-order one or a malformed secret", () => {
    const pk = decodePublicKey("ERERERERERERERERERERERERERERERERERERERERERE");
    expect(pk?.length).toBe(32);
    if (!pk) return;
    const key = new Uint8Array(32).fill(7);
    const secret = "0123456789ABCDEF";
    expect(sealSharedKeyForBridge(pk, key, "A", 1, secret).split(".")).toHaveLength(2);
    expect(() => sealSharedKeyForBridge(new Uint8Array(32), key, "A", 1, secret)).toThrow();
    expect(() => sealSharedKeyForBridge(pk, key, "A", 1, "too short")).toThrow();
    expect(decodePublicKey("too-short")).toBeNull();
  });
});
