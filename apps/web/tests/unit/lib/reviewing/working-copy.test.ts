import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clearContentKey, setContentKey } from "@/lib/crypto/content-key";
import { encryptEnvelope } from "@/lib/crypto/envelope";
import {
  clearWorkingCopies,
  deleteWorkingCopy,
  hasWorkingCopy,
  loadWorkingCopy,
  saveWorkingCopy,
  setWorkingCopyBackend,
  type WorkingCopy,
  type WorkingCopyBackend,
} from "@/lib/reviewing/working-copy";

function makeKey(seed = 7): Uint8Array {
  const k = new Uint8Array(32);
  k.fill(seed);
  return k;
}

/** Inspectable in-memory backend so tests can assert on stored bytes. */
function memoryBackend(): WorkingCopyBackend & { raw: Map<string, string> } {
  const raw = new Map<string, string>();
  return {
    raw,
    get: (k) => Promise.resolve(raw.get(k)),
    set: (k, v) => {
      raw.set(k, v);
      return Promise.resolve();
    },
    delete: (k) => {
      raw.delete(k);
      return Promise.resolve();
    },
    keys: () => Promise.resolve([...raw.keys()]),
  };
}

const sample: WorkingCopy = {
  proposalId: "prop-1",
  body: "# Edited\n\nA reviewed body with **changes**.",
  frontmatter: { type: "decision", status: "proposed" },
  path: "captures/2026-06/edited.md",
  updatedAt: 1_700_000_000_000,
};

let backend: ReturnType<typeof memoryBackend>;

beforeEach(() => {
  backend = memoryBackend();
  setWorkingCopyBackend(backend);
  setContentKey(makeKey());
});

afterEach(() => {
  setWorkingCopyBackend(null);
  clearContentKey();
});

describe("working-copy round-trip", () => {
  it("saves and loads an identical working copy", async () => {
    await saveWorkingCopy(sample);
    const loaded = await loadWorkingCopy("prop-1");
    expect(loaded).toEqual(sample);
  });

  it("overwrites a prior working copy for the same proposal", async () => {
    await saveWorkingCopy(sample);
    await saveWorkingCopy({ ...sample, body: "rewritten", updatedAt: 1_700_000_001_000 });
    const loaded = await loadWorkingCopy("prop-1");
    expect(loaded?.body).toBe("rewritten");
    expect(loaded?.updatedAt).toBe(1_700_000_001_000);
    expect(backend.raw.size).toBe(1);
  });

  it("returns null for an absent proposal", async () => {
    expect(await loadWorkingCopy("nope")).toBeNull();
  });
});

describe("working-copy at-rest encryption", () => {
  it("never stores plaintext body, frontmatter, or path", async () => {
    await saveWorkingCopy(sample);
    const stored = backend.raw.get("prop-1");
    expect(stored).toBeDefined();
    expect(stored).not.toContain("reviewed body");
    expect(stored).not.toContain("captures/2026-06/edited.md");
    expect(stored).not.toContain("proposed");
  });

  it("isolates working copies by proposal id (AD binding)", async () => {
    await saveWorkingCopy(sample);
    // Re-key the same ciphertext under a different IDB key: decrypt must
    // fail the AD check and the poisoned record is pruned.
    const stored = backend.raw.get("prop-1");
    expect(stored).toBeDefined();
    backend.raw.set("prop-2", stored as string);
    expect(await loadWorkingCopy("prop-2")).toBeNull();
    expect(await hasWorkingCopy("prop-2")).toBe(false);
  });

  it("prunes a record it cannot decrypt (e.g. a different account's key)", async () => {
    await saveWorkingCopy(sample);
    setContentKey(makeKey(99)); // different account
    expect(await loadWorkingCopy("prop-1")).toBeNull();
    expect(backend.raw.has("prop-1")).toBe(false);
  });

  it("coerces a malformed frontmatter (array / non-object) back to {}", async () => {
    const key = makeKey();
    setContentKey(key);
    const { adForWorkingCopy } = await import("@/lib/crypto/envelope");
    const malformed = JSON.stringify({
      body: "b",
      frontmatter: ["not", "an", "object"],
      path: null,
    });
    backend.raw.set("prop-arr", encryptEnvelope(malformed, key, adForWorkingCopy("prop-arr")));
    const loaded = await loadWorkingCopy("prop-arr");
    expect(loaded?.frontmatter).toEqual({});
    expect(Array.isArray(loaded?.frontmatter)).toBe(false);
  });

  it("prunes a record whose plaintext is not valid JSON", async () => {
    const key = makeKey();
    setContentKey(key);
    // Encrypt junk under the correct key + AD so decryption succeeds but
    // JSON.parse throws.
    const { adForWorkingCopy } = await import("@/lib/crypto/envelope");
    backend.raw.set("prop-x", encryptEnvelope("not json {", key, adForWorkingCopy("prop-x")));
    expect(await loadWorkingCopy("prop-x")).toBeNull();
    expect(backend.raw.has("prop-x")).toBe(false);
  });
});

describe("working-copy without a content key", () => {
  it("refuses to save", async () => {
    clearContentKey();
    await expect(saveWorkingCopy(sample)).rejects.toThrow(/content key/);
    expect(backend.raw.size).toBe(0);
  });

  it("loads null but leaves the record in place for a later unlock", async () => {
    await saveWorkingCopy(sample);
    clearContentKey();
    expect(await loadWorkingCopy("prop-1")).toBeNull();
    // Not pruned — the user just needs to unlock; the draft survives.
    expect(backend.raw.has("prop-1")).toBe(true);
  });
});

describe("working-copy deletion", () => {
  it("delete removes a single working copy", async () => {
    await saveWorkingCopy(sample);
    await deleteWorkingCopy("prop-1");
    expect(await loadWorkingCopy("prop-1")).toBeNull();
  });

  it("clear removes every working copy", async () => {
    await saveWorkingCopy(sample);
    await saveWorkingCopy({ ...sample, proposalId: "prop-2" });
    await clearWorkingCopies();
    expect(backend.raw.size).toBe(0);
  });

  it("hasWorkingCopy reports existence without the content key", async () => {
    await saveWorkingCopy(sample);
    clearContentKey();
    expect(await hasWorkingCopy("prop-1")).toBe(true);
    expect(await hasWorkingCopy("absent")).toBe(false);
  });
});
