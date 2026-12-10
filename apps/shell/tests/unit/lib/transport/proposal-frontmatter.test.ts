/**
 * An agent's edit as the web transport accepts and undoes it. Its frontmatter
 * changes land only on the keys the agent changed, never one the person changed
 * after the agent read the note; its text lands only on the head it was judged
 * against.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Frontmatter, Proposal } from "@/lib/api/types";
import {
  adForProposal,
  adForProposalMeta,
  encryptEnvelope,
  fingerprintOf,
  sharedKeyFor,
} from "@/lib/crypto";
import type { Transport } from "@/lib/transport/types";
import { APPROVAL_SECRET, type FakeServer, installFakeServer } from "./fake-server";
import { contentKey, TEST_KDF as KDF, unlockedHttpTransport } from "./harness";

const PROPOSAL = "prop_fm";
const PAIRING = "pair_1";

describe("an agent's frontmatter change", () => {
  let server: FakeServer;
  let transport: Transport;

  beforeEach(async () => {
    server = installFakeServer(KDF);
    transport = await unlockedHttpTransport();
  });

  afterEach(() => {
    transport.lock();
    vi.restoreAllMocks();
  });

  async function sharedKey(): Promise<Uint8Array> {
    return sharedKeyFor(await contentKey(server), server.sharedKeyVersion());
  }

  /** A shared note with `frontmatter`, and a bridge connected to read it. */
  async function sharedNote(frontmatter: Frontmatter): Promise<string> {
    const note = await transport.notes.createNote({
      body: "before",
      path: "work/plan",
      frontmatter,
    });
    await transport.folders.settings.set("work", "shared");
    const pk = new Uint8Array(32).fill(0x71);
    const b64 = btoa(String.fromCharCode(...pk))
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
    server.addBridgeRequest({
      request_id: "breq_fm",
      public_key: b64,
      fingerprint: fingerprintOf(pk),
      label: "laptop",
    });
    const found = await transport.bridges.find(fingerprintOf(pk));
    await transport.bridges.approve(found as NonNullable<typeof found>, APPROVAL_SECRET);
    return note.note_id;
  }

  /** What a bridge files for an edit, sealed as it seals one. */
  async function sealedRow(
    noteId: string,
    sealed: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const key = await sharedKey();
    const meta = {
      v: 1,
      path: "work/plan",
      // The note's frontmatter as the bridge listed it: never a change.
      frontmatter: { status: "listed by the bridge" },
      summary: null,
      target: noteId,
      base: null,
      ...sealed,
    };
    return {
      proposal_id: PROPOSAL,
      target_note_id: noteId,
      pairing_id: PAIRING,
      nonce: "",
      associated_data: "",
      status: "pending",
      created_at: "2026-11-25T00:00:00Z",
      resolved_at: null,
      resolution_reason_ciphertext: null,
      seal_key: server.sharedKeyVersion(),
      body_ciphertext: encryptEnvelope(
        new TextEncoder().encode("after"),
        key,
        adForProposal(PROPOSAL, PAIRING),
      ),
      meta: encryptEnvelope(
        new TextEncoder().encode(JSON.stringify(meta)),
        key,
        adForProposalMeta(PROPOSAL),
      ),
    };
  }

  /** File it for review, and return the queue's copy. */
  async function file(noteId: string, sealed: Record<string, unknown>): Promise<Proposal> {
    server.waiting.push(await sealedRow(noteId, sealed));
    const listed = (await transport.proposals.list("pending")).find(
      (p) => p.proposal_id === PROPOSAL,
    );
    if (!listed) throw new Error("not listed");
    return listed;
  }

  async function accept(noteId: string, proposal: Proposal): Promise<void> {
    server.acceptsFor(noteId);
    await transport.proposals.accept({
      proposal,
      body: "after",
      badge: "edit",
      pairingLabel: "laptop",
    });
  }

  async function frontmatterOf(noteId: string): Promise<Frontmatter | undefined> {
    return (await transport.notes.list()).find((n) => n.note_id === noteId)?.frontmatter;
  }

  /** Writes to the note's record since call `from`. */
  const metaWrites = (noteId: string, from: number) =>
    server.calls
      .slice(from)
      .filter((c) => c.method === "POST" && c.path === "/notes/batch")
      .flatMap((c) => (c.body?.notes ?? []) as Array<{ note_id: string; meta?: unknown }>)
      .filter((n) => n.note_id === noteId && n.meta !== undefined);

  it("accepting applies the keys the agent changed and keeps the rest", async () => {
    const id = await sharedNote({ status: "draft", next: "ship it", stale: true });
    const proposal = await file(id, {
      frontmatter_changes: [
        { key: "owner", to: "agent" },
        { key: "stale", from: true },
        { key: "status", from: "draft", to: "done" },
      ],
    });
    expect(proposal.frontmatter_changes).toHaveLength(3);
    await accept(id, proposal);
    expect(await frontmatterOf(id)).toEqual({ status: "done", next: "ship it", owner: "agent" });
  });

  it("never writes over a key the person changed after the agent read the note", async () => {
    const id = await sharedNote({ status: "draft", updated: "2026-11-23" });
    const proposal = await file(id, {
      frontmatter_changes: [
        { key: "status", from: "draft", to: "done" },
        { key: "updated", from: "2026-11-23", to: "2026-11-25" },
      ],
    });
    await transport.notes.updateMetadata(id, {
      frontmatter: { status: "blocked", updated: "2026-11-23" },
    });
    await accept(id, proposal);
    expect(await frontmatterOf(id)).toEqual({ status: "blocked", updated: "2026-11-25" });
  });

  it("an edit with no frontmatter change writes none, whatever frontmatter it carries", async () => {
    const id = await sharedNote({ status: "draft" });
    const proposal = await file(id, {});
    expect(proposal.frontmatter_changes).toBeUndefined();
    const from = server.calls.length;
    await accept(id, proposal);
    expect(metaWrites(id, from)).toEqual([]);
    expect(await frontmatterOf(id)).toEqual({ status: "draft" });
  });

  it("an undo puts back the keys it changed that still hold the agent's value", async () => {
    const id = await sharedNote({ status: "draft", next: "a" });
    const proposal = await file(id, {
      frontmatter_changes: [
        { key: "status", from: "draft", to: "done" },
        { key: "owner", to: "agent" },
      ],
    });
    await accept(id, proposal);
    await transport.notes.updateMetadata(id, {
      frontmatter: { status: "done", next: "b", owner: "me now" },
    });
    await transport.proposals.undo(PROPOSAL);
    expect(await frontmatterOf(id)).toEqual({ status: "draft", next: "b", owner: "me now" });
  });

  it("an undo of an auto-accepted edit puts back its keys, read from History", async () => {
    const id = await sharedNote({ status: "draft" });
    // The bridge landed it: the note holds the agent's value, and History lists
    // it. This page never saw it waiting.
    const row = await sealedRow(id, {
      frontmatter_changes: [{ key: "status", from: "draft", to: "done" }],
    });
    server.resolved.push({ ...row, status: "accepted", auto_accepted: true });
    await transport.notes.updateMetadata(id, { frontmatter: { status: "done" } });
    server.acceptsFor(id);

    await transport.proposals.undo(PROPOSAL);
    expect(await frontmatterOf(id)).toEqual({ status: "draft" });
  });

  it("text merged after the note changed lands only on the head it was merged against", async () => {
    const id = await sharedNote({});
    const proposal = await file(id, {});
    server.acceptsFor(id);
    const save = async (body: string) => {
      const head = await transport.notes.readBody(id, { fresh: true });
      await transport.notes.patchBody(id, {
        body,
        opCount: head.opCount + 1,
        previousSnapshotId: head.snapshotId,
      });
    };
    const acceptOn = async (base: string) =>
      transport.proposals.accept(
        { proposal, body: "after", badge: "edit", pairingLabel: "laptop" },
        { body: "merged", base },
      );
    await save("typed after the agent read it");
    const mergedOn = (await transport.notes.readBody(id, { fresh: true })).snapshotId;
    await expect(
      transport.proposals.accept({
        proposal,
        body: "after",
        badge: "edit",
        pairingLabel: "laptop",
      }),
    ).rejects.toMatchObject({ status: 409, code: "conflict" });

    await save("typed while merging");
    await expect(acceptOn(mergedOn)).rejects.toMatchObject({ status: 409, code: "conflict" });

    await acceptOn((await transport.notes.readBody(id, { fresh: true })).snapshotId);
    expect((await transport.notes.readBody(id, { fresh: true })).body).toBe("merged");
  });

  it("a change list the web app would refuse makes the proposal unreadable", async () => {
    const id = await sharedNote({});
    const proposal = await file(id, { frontmatter_changes: [{ key: "a", to: { nested: 1 } }] });
    expect(await transport.proposals.readBody(proposal)).toEqual({ decryptError: "ad_mismatch" });
  });
});
