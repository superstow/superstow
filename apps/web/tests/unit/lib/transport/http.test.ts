/**
 * Transport-seam crypto round-trip. The existing suite can't catch a seal/AD
 * regression because the fetch mock treats ciphertext OPAQUELY (it never
 * decrypts). This test seals through `HttpTransport`, then decrypts the result
 * under the reconstructed associated data with the same key — proving the
 * transport binds the right AD in the right order. It's the guard for the
 * highest-risk part of Phase 2 (the proposal-accept materialize re-seal).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DecryptedProposal } from "@/components/reviewing/proposal-data";
import { api } from "@/lib/api/client";
import { ApiErrorResponse } from "@/lib/api/errors";
import { install } from "@/lib/api/mock/install";
import { SEED_ACCOUNT_NUMBER, SEED_KDF_PARAMS, SEED_PASSPHRASE } from "@/lib/api/mock/seed";
import { store } from "@/lib/api/mock/store";
import type { Proposal, ProposalAcceptRequest } from "@/lib/api/types";
import {
  adForMcpWrappedKey,
  adForOpUnderProposal,
  adForSnapshot,
  base64ToBytes,
  decryptEnvelope,
  deriveContentKey,
} from "@/lib/crypto";
import { createTestTransport, type Transport, TransportLockedError } from "@/lib/transport";

const originalFetch = globalThis.fetch;
const textDecoder = new TextDecoder();

function mkProposal(overrides: Partial<Proposal>): Proposal {
  return {
    proposal_id: "prop-x",
    target_note_id: null,
    pairing_id: "pair-x",
    body_ciphertext: "",
    nonce: "",
    associated_data: "",
    status: "pending",
    created_at: "2026-07-16T00:00:00Z",
    resolved_at: null,
    resolution_reason_ciphertext: null,
    ...overrides,
  };
}

let key: Uint8Array;
let transport: Transport;

beforeEach(async () => {
  (globalThis as { window?: object }).window ??= {};
  (window as unknown as Record<string, unknown>).__mvMockLatency = false;
  await install();
  key = await deriveContentKey(SEED_PASSPHRASE, SEED_KDF_PARAMS);
  transport = createTestTransport();
  await transport.unlock({ key });
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  transport.lock();
  vi.restoreAllMocks();
});

describe("HttpTransport crypto round-trip", () => {
  it("createNote seals a snapshot that readBody decrypts to the same plaintext", async () => {
    const meta = await transport.notes.createNote({ type: "capture", body: "# hello\nworld" });
    const read = await transport.notes.readBody(meta.note_id);
    expect(read.body).toBe("# hello\nworld");
  });

  it("patchBody seals a fresh head that readBody decrypts", async () => {
    const meta = await transport.notes.createNote({ type: "capture", body: "v1" });
    const head = await transport.notes.readBody(meta.note_id);
    await transport.notes.patchBody(meta.note_id, {
      body: "v2",
      previousSnapshotId: head.snapshotId,
      opCount: head.opCount + 1,
    });
    const read = await transport.notes.readBody(meta.note_id);
    expect(read.body).toBe("v2");
  });

  it("accept (new note) materialises a snapshot that decrypts on read", async () => {
    const proposal = mkProposal({ proposal_id: "p-new", target_note_id: null, type: "capture" });
    store.proposals.set(proposal.proposal_id, proposal);
    const item: DecryptedProposal = {
      proposal,
      badge: "new",
      pairingLabel: "x",
      body: "agent-authored body",
    };
    const noteId = await transport.proposals.accept(item);
    const read = await transport.notes.readBody(noteId);
    expect(read.body).toBe("agent-authored body");
  });

  it("accept (edit) seals the op under the op-AD and the snapshot under the snapshot-AD", async () => {
    // Target note to edit. The mock's accept doesn't apply the materialized
    // snapshot, so we verify the seal by capturing the request and decrypting
    // its ciphertext directly under the reconstructed ADs.
    const target = await transport.notes.createNote({ type: "capture", body: "original" });
    const proposal = mkProposal({ proposal_id: "p-edit", target_note_id: target.note_id });
    store.proposals.set(proposal.proposal_id, proposal);
    const acceptSpy = vi.spyOn(api.proposals, "accept");

    const item: DecryptedProposal = {
      proposal,
      badge: "edit",
      pairingLabel: "x",
      body: "edited body",
    };
    await transport.proposals.accept(item);

    const sent = acceptSpy.mock.calls[0]?.[1] as ProposalAcceptRequest | undefined;
    const op = sent?.edited_ops?.[0];
    const snap = sent?.materialized_snapshot;
    if (!op || !snap) throw new Error("accept must carry edited_ops + materialized_snapshot");
    // The replace_body op must decrypt under adForOpUnderProposal(proposalId).
    const opPlain = decryptEnvelope(op.payload_ciphertext, key, adForOpUnderProposal("p-edit"));
    expect(textDecoder.decode(opPlain)).toBe("edited body");
    // The materialized snapshot must decrypt under adForSnapshot(target, snapshot_id).
    const snapPlain = decryptEnvelope(
      snap.ciphertext,
      key,
      adForSnapshot(target.note_id, snap.snapshot_id),
    );
    expect(textDecoder.decode(snapPlain)).toBe("edited body");
  });

  it("readBody throws under the wrong key (AD/key binding is real)", async () => {
    const meta = await transport.notes.createNote({ type: "capture", body: "secret" });
    await transport.unlock({ key: new Uint8Array(32).fill(0xaa) });
    await expect(transport.notes.readBody(meta.note_id)).rejects.toThrow();
  });

  it("wrapContentKey wraps the derived content key so the pairing key unwraps it", async () => {
    // The transport derives the content key and seals it under adForMcpWrappedKey.
    // The mock can't verify that crypto, so unwrap it here: decrypt the wrapped
    // blob with the returned pairing key under the reconstructed AD and confirm
    // it equals the independently-derived content key.
    const { wrappedContentKey, pairingKey } = await transport.pairings.wrapContentKey({
      accountId: SEED_ACCOUNT_NUMBER,
      passphrase: SEED_PASSPHRASE,
    });
    const pairingKeyBytes = base64ToBytes(pairingKey);
    const unwrapped = decryptEnvelope(
      wrappedContentKey,
      pairingKeyBytes,
      adForMcpWrappedKey(SEED_ACCOUNT_NUMBER),
    );
    const expected = await deriveContentKey(SEED_PASSPHRASE, SEED_KDF_PARAMS);
    expect(unwrapped).toEqual(expected);
  });

  it("wrapContentKey binds the account into the AD (wrong account fails to unwrap)", async () => {
    const { wrappedContentKey, pairingKey } = await transport.pairings.wrapContentKey({
      accountId: SEED_ACCOUNT_NUMBER,
      passphrase: SEED_PASSPHRASE,
    });
    const pairingKeyBytes = base64ToBytes(pairingKey);
    // Same key, wrong account in the AD → the AEAD tag check must reject it.
    expect(() =>
      decryptEnvelope(
        wrappedContentKey,
        pairingKeyBytes,
        adForMcpWrappedKey("ACRN-0000-0000-0000-0000"),
      ),
    ).toThrow();
  });
});

describe("HttpTransport readBody guards + keyless placeholder", () => {
  it("createNote({ body: null }) posts an unsealed keyless placeholder", async () => {
    const meta = await transport.notes.createNote({ type: "composer", body: null });
    // Stored with an empty ciphertext and no seal (the composer-create shape).
    const snap = await api.notes.get(meta.note_id);
    expect(snap.ciphertext).toBe("");
  });

  it("readBody is strict: an empty ciphertext fails loud rather than reading empty", async () => {
    // An empty ciphertext is unauthenticated; the general reader must never
    // silently render it as an empty body (that would let a server blank a note
    // and bait a destructive overwrite). Reading a placeholder is a
    // composer-scoped concern, not this reader's.
    const meta = await transport.notes.createNote({ type: "composer", body: null });
    await expect(transport.notes.readBody(meta.note_id)).rejects.toThrow();
  });

  it("readComposerBody reads a fresh placeholder as empty, but decrypts a sealed body", async () => {
    // A fresh composer (placeholder, op_count 0) reads back as an empty body...
    const placeholder = await transport.notes.createNote({ type: "composer", body: null });
    const fresh = await transport.notes.readComposerBody(placeholder.note_id);
    expect(fresh.body).toBe("");
    // ...while a sealed composer body still round-trips through decrypt.
    const sealed = await transport.notes.createNote({ type: "composer", body: "instructions" });
    const read = await transport.notes.readComposerBody(sealed.note_id);
    expect(read.body).toBe("instructions");
  });

  it("a keyless placeholder create needs no key; a sealed body while locked throws", async () => {
    transport.lock();
    // No content key required for the unsealed placeholder.
    const placeholder = await transport.notes.createNote({ type: "composer", body: null });
    expect(placeholder.note_id).toBeTruthy();
    // Sealing a real body without a key is a locked-vault error.
    await expect(transport.notes.createNote({ type: "capture", body: "x" })).rejects.toThrow(
      TransportLockedError,
    );
  });

  it("readBody rejects a note the server returned under a different id", async () => {
    const meta = await transport.notes.createNote({ type: "capture", body: "x" });
    const real = await api.notes.get(meta.note_id);
    // Simulate a substituted note: same shape, wrong note_id. The AD would still
    // verify against the wrong id, so the guard is the only thing that catches it.
    vi.spyOn(api.notes, "get").mockResolvedValue({ ...real, note_id: "note_someoneelse" });
    await expect(transport.notes.readBody(meta.note_id)).rejects.toThrow(ApiErrorResponse);
  });

  it("readComposerBody rejects a note the server returned under a different id", async () => {
    const meta = await transport.notes.createNote({ type: "composer", body: "instr" });
    const real = await api.notes.get(meta.note_id);
    vi.spyOn(api.notes, "get").mockResolvedValue({ ...real, note_id: "note_someoneelse" });
    await expect(transport.notes.readComposerBody(meta.note_id)).rejects.toThrow(ApiErrorResponse);
  });
});
