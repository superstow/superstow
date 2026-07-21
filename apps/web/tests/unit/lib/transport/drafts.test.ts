/**
 * `transport.drafts` — review working copies, sealed at rest.
 *
 * These cases moved here from the draft store's own suite when custody of the
 * content key consolidated into the transport. `drafts-store.ts` is now a
 * crypto-free key/value substrate; everything asserted below — the AD binding,
 * the prune-vs-preserve split, the locked-vault behaviour — is the gateway's.
 *
 * The backend is INJECTED rather than installed globally, so this suite's
 * storage is its own and its assertions on raw bytes can't be perturbed by a
 * neighbouring test.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { adForWorkingCopy, encryptEnvelope } from "@/lib/crypto/envelope";
import {
  createTestTransport,
  type Draft,
  type DraftBackend,
  type Transport,
  TransportLockedError,
} from "@/lib/transport";

function makeKey(seed = 7): Uint8Array {
  const k = new Uint8Array(32);
  k.fill(seed);
  return k;
}

/** Inspectable in-memory backend so tests can assert on stored bytes. */
function memoryBackend(): DraftBackend & { raw: Map<string, string> } {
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
  };
}

const sample: Draft = {
  proposalId: "prop-1",
  body: "# Edited\n\nA reviewed body with **changes**.",
  frontmatter: { type: "decision", status: "proposed" },
  path: "captures/2026-06/edited.md",
  updatedAt: 1_700_000_000_000,
};

let backend: ReturnType<typeof memoryBackend>;
let transport: Transport;

beforeEach(() => {
  backend = memoryBackend();
  transport = createTestTransport({ draftBackend: backend });
  void transport.unlock({ key: makeKey() });
});

afterEach(() => {
  transport.lock();
});

describe("drafts round-trip", () => {
  it("saves and loads an identical working copy", async () => {
    await transport.drafts.save(sample);
    const loaded = await transport.drafts.load("prop-1");
    expect(loaded).toEqual(sample);
  });

  it("overwrites a prior working copy for the same proposal", async () => {
    await transport.drafts.save(sample);
    await transport.drafts.save({ ...sample, body: "rewritten", updatedAt: 1_700_000_001_000 });
    const loaded = await transport.drafts.load("prop-1");
    expect(loaded?.body).toBe("rewritten");
    expect(loaded?.updatedAt).toBe(1_700_000_001_000);
    expect(backend.raw.size).toBe(1);
  });

  it("returns null for an absent proposal", async () => {
    expect(await transport.drafts.load("nope")).toBeNull();
  });
});

describe("drafts at-rest encryption", () => {
  it("never stores plaintext body, frontmatter, or path", async () => {
    await transport.drafts.save(sample);
    const stored = backend.raw.get("prop-1");
    expect(stored).toBeDefined();
    expect(stored).not.toContain("reviewed body");
    expect(stored).not.toContain("captures/2026-06/edited.md");
    expect(stored).not.toContain("proposed");
  });

  it("isolates working copies by proposal id (AD binding)", async () => {
    await transport.drafts.save(sample);
    // Re-key the same ciphertext under a different IDB key: decrypt must
    // fail the AD check and the poisoned record is pruned.
    const stored = backend.raw.get("prop-1");
    expect(stored).toBeDefined();
    backend.raw.set("prop-2", stored as string);
    expect(await transport.drafts.load("prop-2")).toBeNull();
    expect(backend.raw.has("prop-2")).toBe(false);
  });

  it("prunes a record it cannot decrypt (e.g. a different account's key)", async () => {
    await transport.drafts.save(sample);
    await transport.unlock({ key: makeKey(99) }); // different account
    expect(await transport.drafts.load("prop-1")).toBeNull();
    expect(backend.raw.has("prop-1")).toBe(false);
  });

  it("coerces a malformed frontmatter (array / non-object) back to {}", async () => {
    // Unlock under the very buffer we seal with: `unlock` zeroes the buffer it
    // replaces, so a forged record must use the key the transport now holds.
    const key = makeKey();
    await transport.unlock({ key });
    const malformed = JSON.stringify({
      body: "b",
      frontmatter: ["not", "an", "object"],
      path: null,
    });
    backend.raw.set("prop-arr", encryptEnvelope(malformed, key, adForWorkingCopy("prop-arr")));
    const loaded = await transport.drafts.load("prop-arr");
    expect(loaded?.frontmatter).toEqual({});
    expect(Array.isArray(loaded?.frontmatter)).toBe(false);
  });

  it("prunes a record whose plaintext is not valid JSON", async () => {
    const key = makeKey();
    await transport.unlock({ key });
    // Encrypt junk under the correct key + AD so decryption succeeds but
    // JSON.parse throws.
    backend.raw.set("prop-x", encryptEnvelope("not json {", key, adForWorkingCopy("prop-x")));
    expect(await transport.drafts.load("prop-x")).toBeNull();
    expect(backend.raw.has("prop-x")).toBe(false);
  });
});

describe("drafts without a content key", () => {
  it("refuses to save", async () => {
    transport.lock();
    // Fails loud rather than degrading to a plaintext draft on disk.
    await expect(transport.drafts.save(sample)).rejects.toThrow(TransportLockedError);
    expect(backend.raw.size).toBe(0);
  });

  it("loads null but leaves the record in place for a later unlock", async () => {
    await transport.drafts.save(sample);
    transport.lock();
    expect(await transport.drafts.load("prop-1")).toBeNull();
    // Not pruned — the user just needs to unlock; the draft survives.
    expect(backend.raw.has("prop-1")).toBe(true);
  });
});

describe("drafts deletion", () => {
  it("delete removes a single working copy", async () => {
    await transport.drafts.save(sample);
    await transport.drafts.delete("prop-1");
    expect(await transport.drafts.load("prop-1")).toBeNull();
  });
});
