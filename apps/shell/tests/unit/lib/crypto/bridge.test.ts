import { describe, expect, it } from "vitest";
import {
  adForBridgeWrap,
  adForProposalMeta,
  decodePublicKey,
  fingerprintOf,
  sealForBridge,
  sharedKeyFor,
} from "@/lib/crypto";

describe("bridge crypto", () => {
  // The same vectors the Rust tests pin: a fingerprint and the v2 shared key
  // were computed independently there, so a drift on either side fails here.
  it("matches the Rust fingerprint vector", () => {
    expect(fingerprintOf(new Uint8Array(32).fill(0x11))).toBe("KG48S-00QZX");
  });

  it("derives shared key versions exactly as Rust does", () => {
    const content = new Uint8Array(32).fill(0x2a);
    const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
    expect(hex(sharedKeyFor(content, 1))).toBe(
      "e2877d7b707c59aeab7dd23174c19c655d2a8c25ccfd8fa60ea02c670819b339",
    );
    expect(hex(sharedKeyFor(content, 2))).toBe(
      "d0d50341c2e75f480c52bd82d22c27bc313cc3ef2206a6c36aa714894329e424",
    );
    expect(() => sharedKeyFor(content, 0)).toThrow();
  });

  it("lays out the bridge-wrap and proposal-meta ADs as Rust does", () => {
    expect(Array.from(adForBridgeWrap("ACRN-0001", 2))).toEqual([
      ...Array.from(new TextEncoder().encode("ACRN-0001")),
      0,
      0,
      0,
      2,
      0x0c,
    ]);
    expect(Array.from(adForProposalMeta("prop-001")).at(-1)).toBe(0x0d);
  });

  it("seals to a public key, and refuses a low-order one", () => {
    const pk = decodePublicKey("ERERERERERERERERERERERERERERERERERERERERERE");
    expect(pk?.length).toBe(32);
    if (!pk) return;
    const sealed = sealForBridge(pk, new Uint8Array([1, 2, 3]), adForBridgeWrap("A", 1));
    expect(sealed.split(".")).toHaveLength(2);
    expect(() =>
      sealForBridge(new Uint8Array(32), new Uint8Array([1]), new Uint8Array()),
    ).toThrow();
    expect(decodePublicKey("too-short")).toBeNull();
  });
});
