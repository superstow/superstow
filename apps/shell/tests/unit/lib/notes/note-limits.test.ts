import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { newNoteId } from "@/lib/crypto";
import { adForNoteMeta, adForSnapshot, encryptEnvelope } from "@/lib/crypto/envelope";
import { maxPlainBytes, sealedLength } from "@/lib/crypto/envelope-size";
import {
  BODY_SEALED_MAX,
  bodyOverLimit,
  formatSize,
  META_SEALED_MAX,
} from "@/lib/notes/note-limits";

describe("sealedLength", () => {
  it("is the length of a real envelope, for a note body and its metadata", () => {
    const key = new Uint8Array(32);
    const noteId = newNoteId();
    for (const ad of [adForSnapshot(noteId, crypto.randomUUID()), adForNoteMeta(noteId)]) {
      for (const n of [0, 1, 2, 3, 4, 100, 65_537]) {
        expect(encryptEnvelope(new Uint8Array(n), key, ad).length).toBe(sealedLength(n, ad.length));
      }
    }
  });

  it("finds the most plaintext that fits", () => {
    for (const limit of [1000, BODY_SEALED_MAX, META_SEALED_MAX]) {
      const max = maxPlainBytes(limit, 62);
      expect(sealedLength(max, 62)).toBeLessThanOrEqual(limit);
      expect(sealedLength(max + 3, 62)).toBeGreaterThan(limit);
    }
  });
});

describe("note limits", () => {
  it("are the engine's limits", () => {
    const sealed = readFileSync(
      resolve(process.cwd(), "../../crates/superstow-engine/src/sealed.rs"),
      "utf8",
    );
    // `pub const NAME: usize = 8 * 1024 * 1024;`, evaluated.
    const engine = (name: string) => {
      const m = new RegExp(`pub const ${name}: usize = ([\\d_ *]+);`).exec(sealed);
      if (!m?.[1]) throw new Error(`${name} not found in the engine`);
      return m[1].split("*").reduce((acc, n) => acc * Number(n.trim().replaceAll("_", "")), 1);
    };
    expect(engine("MAX_SNAPSHOT_BYTES")).toBe(BODY_SEALED_MAX);
    expect(engine("MAX_META_BYTES")).toBe(META_SEALED_MAX);
  });

  it("counts a body in UTF-8 bytes, not characters", () => {
    // Three bytes a character: 2.5 M characters is 7.5 MB.
    const over = bodyOverLimit("\u20ac".repeat(2_500_000));
    expect(over?.bytes).toBe(7_500_000);
    expect(bodyOverLimit("a".repeat(2_500_000))).toBeNull();
  });

  it("formats sizes plainly", () => {
    expect(formatSize(7 * 1024 * 1024)).toBe("7.0 MB");
    expect(formatSize(420 * 1024)).toBe("420 KB");
    expect(formatSize(1)).toBe("1 KB");
  });
});
