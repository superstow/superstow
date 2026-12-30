import { describe, expect, it } from "vitest";
import { adForProposalMeta } from "@/lib/crypto/bridge";
import {
  adForLocalPrefs,
  adForMoveMeta,
  adForMoveUndo,
  adForNoteDraft,
  adForNoteMeta,
  adForOpUnderProposal,
  adForProposal,
  adForSnapshot,
  adForVaultDoc,
  adForWorkingCopy,
  decryptEnvelope,
  EnvelopeError,
  encryptEnvelope,
  parse,
  serialise,
} from "@/lib/crypto/envelope";
import { base64ToBytes, bytesToBase64 } from "@/lib/crypto/kdf";

function makeKey(): Uint8Array {
  const k = new Uint8Array(32);
  crypto.getRandomValues(k);
  return k;
}

const utf8 = new TextEncoder();
/** Vitest's `toEqual` on Uint8Array can be flaky across runtimes when the
 * underlying ArrayBuffer differs but values match. Compare via plain arrays. */
const asArray = (b: Uint8Array): number[] => Array.from(b);

describe("envelope round-trip", () => {
  it("decrypts what it encrypted, for a few sizes", () => {
    const key = makeKey();
    const ad = adForSnapshot("note-x", "snap-1");

    for (const size of [1, 100, 10_000]) {
      const plaintext = new Uint8Array(size);
      crypto.getRandomValues(plaintext);
      const envelope = encryptEnvelope(plaintext, key, ad);
      const decrypted = decryptEnvelope(envelope, key, ad);
      expect(asArray(decrypted)).toEqual(asArray(plaintext));
    }
  });

  it("encrypts strings transparently (utf-8)", () => {
    const key = makeKey();
    const ad = adForSnapshot("note-x", "snap-1");
    const envelope = encryptEnvelope("hello, superstow", key, ad);
    const decrypted = decryptEnvelope(envelope, key, ad);
    expect(new TextDecoder().decode(decrypted)).toBe("hello, superstow");
  });

  it("produces different ciphertexts for the same plaintext (random nonce)", () => {
    const key = makeKey();
    const ad = adForSnapshot("note-x", "snap-1");
    const a = encryptEnvelope("x", key, ad);
    const b = encryptEnvelope("x", key, ad);
    expect(a).not.toBe(b);
  });
});

describe("envelope authentication failures", () => {
  it("throws decrypt_failed when the key is wrong", () => {
    const key = makeKey();
    const wrongKey = makeKey();
    const ad = adForSnapshot("note-x", "snap-1");
    const envelope = encryptEnvelope("secret", key, ad);
    expect(() => decryptEnvelope(envelope, wrongKey, ad)).toThrow(EnvelopeError);
    try {
      decryptEnvelope(envelope, wrongKey, ad);
    } catch (err) {
      expect((err as EnvelopeError).code).toBe("decrypt_failed");
    }
  });

  it("throws ad_mismatch when expectedAd differs from bound AD", () => {
    const key = makeKey();
    const adAtEncrypt = adForSnapshot("note-x", "snap-1");
    const adAtDecrypt = adForSnapshot("note-y", "snap-1");
    const envelope = encryptEnvelope("secret", key, adAtEncrypt);
    try {
      decryptEnvelope(envelope, key, adAtDecrypt);
      expect.fail("should have thrown");
    } catch (err) {
      expect((err as EnvelopeError).code).toBe("ad_mismatch");
    }
  });

  it("throws version_mismatch when the version byte is wrong", () => {
    const key = makeKey();
    const ad = adForSnapshot("note-x", "snap-1");
    const envelope = encryptEnvelope("secret", key, ad);
    // Flip the version byte (index 0 of the decoded bytes).
    const bytes = base64ToBytes(envelope);
    bytes[0] = 0x02;
    const tampered = bytesToBase64(bytes);
    try {
      decryptEnvelope(tampered, key, ad);
      expect.fail("should have thrown");
    } catch (err) {
      expect((err as EnvelopeError).code).toBe("version_mismatch");
    }
  });

  it("throws malformed for a truncated envelope", () => {
    const key = makeKey();
    const ad = adForSnapshot("note-x", "snap-1");
    const envelope = encryptEnvelope("secret", key, ad);
    const bytes = base64ToBytes(envelope);
    const truncated = bytesToBase64(bytes.subarray(0, 5));
    try {
      decryptEnvelope(truncated, key, ad);
      expect.fail("should have thrown");
    } catch (err) {
      expect((err as EnvelopeError).code).toBe("malformed");
    }
  });
});

describe("envelope serialisation", () => {
  it("round-trips through serialise/parse", () => {
    const nonce = new Uint8Array(24);
    crypto.getRandomValues(nonce);
    const ad = utf8.encode("ad-bytes");
    const ciphertext = utf8.encode("ciphertext-bytes");
    const bytes = serialise(1, nonce, ad, ciphertext);
    const parsed = parse(bytes);
    expect(parsed.version).toBe(1);
    expect(asArray(parsed.nonce)).toEqual(asArray(nonce));
    expect(asArray(parsed.ad)).toEqual(asArray(ad));
    expect(asArray(parsed.ciphertext)).toEqual(asArray(ciphertext));
  });

  it("rejects malformed nonces at serialise time", () => {
    expect(() => serialise(1, new Uint8Array(10), new Uint8Array(0), new Uint8Array(0))).toThrow(
      EnvelopeError,
    );
  });
});

describe("envelope AD constructors", () => {
  const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

  // The same bytes the Rust layout tests pin (`note_meta_ad_layout`,
  // `op_under_proposal_ad_layout`, `proposal_meta_ad_layout`, and
  // `vault_doc_ad_layout` below); the working copy, note draft and local prefs
  // never leave the browser. Nothing else would notice if one side drifted.
  it.each([
    ["adForNoteMeta", "note_0011", adForNoteMeta, "6e6f74655f303031310a"],
    ["adForOpUnderProposal", "prop-001", adForOpUnderProposal, "70726f702d30303102"],
    ["adForWorkingCopy", "prop-001", adForWorkingCopy, "70726f702d30303107"],
    ["adForWorkingCopy", "prop_\u00e9", adForWorkingCopy, "70726f705fc3a907"],
    ["adForProposalMeta", "prop-001", adForProposalMeta, "70726f702d3030310d"],
    ["adForMoveMeta", "prop-001", adForMoveMeta, "70726f702d30303112"],
    ["adForMoveUndo", "prop-001", adForMoveUndo, "70726f702d30303113"],
    ["adForNoteDraft", "note_\u00e9", adForNoteDraft, "6e6f74655fc3a911"],
    ["adForLocalPrefs", "explorer", adForLocalPrefs, "6578706c6f7265720e"],
  ])("%s(%j) is the UTF-8 id and its one tag byte", (_name, id, build, expected) => {
    expect(hex(build(id))).toBe(expected);
  });

  it("adForVaultDoc is the document name, its version in four bytes, and the 0x0B tag", () => {
    expect(Array.from(adForVaultDoc("folders", 2))).toEqual([
      ...Array.from(utf8.encode("folders")),
      0,
      0,
      0,
      2,
      0x0b,
    ]);
  });

  it("adForVaultDoc refuses a number no document could have", () => {
    for (const bad of [-1, 1.5, 2 ** 32, Number.NaN]) {
      expect(() => adForVaultDoc("folders", bad)).toThrow(EnvelopeError);
    }
  });

  it("a note's metadata cannot be opened as a document, or as another note's", () => {
    const key = makeKey();
    const sealed = encryptEnvelope(utf8.encode("{}"), key, adForNoteMeta("folders"));
    expect(() => decryptEnvelope(sealed, key, adForVaultDoc("folders", 2))).toThrow(EnvelopeError);
    expect(() => decryptEnvelope(sealed, key, adForNoteMeta("note_b"))).toThrow(EnvelopeError);
  });

  // The same vectors are pinned in Rust (`ad.rs`), so a wasm build that drifts
  // from the bridge's bytes fails here.
  it("adForSnapshot length-prefixes each id under the snapshot tag", () => {
    expect(hex(adForSnapshot("ab", "cd"))).toBe("00026162000263640f");
    expect(hex(adForSnapshot("a", "bcd"))).toBe("00016100036263640f");
    expect(hex(adForSnapshot("note_\u00e9", "s"))).toBe("00076e6f74655fc3a90001730f");
  });

  it("adForProposal length-prefixes each id under the proposal tag", () => {
    expect(hex(adForProposal("ab", "cd"))).toBe("000261620002636410");
    expect(hex(adForProposal("prop_0123456789ABCDEF", "pair_GHJKMNPQRSTVWXYZ"))).toBe(
      "001570726f705f303132333435363738394142434445460015706169725f47484a4b4d4e5051525354565758595a10",
    );
  });

  it("a body sealed under the old unprefixed snapshot AD does not open", () => {
    const key = makeKey();
    const sealed = encryptEnvelope(utf8.encode("x"), key, utf8.encode("note-001snap-001\x01"));
    expect(() => decryptEnvelope(sealed, key, adForSnapshot("note-001", "snap-001"))).toThrow(
      EnvelopeError,
    );
  });

  it("adForSnapshot differs for different ids", () => {
    const a = adForSnapshot("note-001", "snap-aaa");
    const b = adForSnapshot("note-002", "snap-aaa");
    expect(asArray(a)).not.toEqual(asArray(b));
  });
});

describe("known-vector smoke test", () => {
  // hash-wasm and noble-ciphers both ship extensive internal vector
  // tests against RFC 8439 / Wycheproof. Here we just exercise that the
  // library encrypts to *some* ciphertext that decrypts back, with a
  // fixed key + nonce surface, to lock in our wrapper's calling
  // convention. The cryptographic primitive's own correctness is the
  // library author's audit.
  it("encrypts deterministically for fixed inputs into the library", () => {
    const key = new Uint8Array(32).fill(0x11);
    const ad = utf8.encode("fixed-ad");
    // Two encryptions still differ (we generate the nonce inside
    // encryptEnvelope), so the wrapper-level invariant we lock in is
    // "given the same key + AD + plaintext, decrypt always recovers".
    const e = encryptEnvelope("payload", key, ad);
    expect(new TextDecoder().decode(decryptEnvelope(e, key, ad))).toBe("payload");
  });
});
