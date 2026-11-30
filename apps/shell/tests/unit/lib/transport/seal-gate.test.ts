/**
 * The seal gate: end-to-end cases on the fake server, then one table per rule
 * on the gate alone.
 */

import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import {
  createApiClient,
  LOCKED_WRITE_TIMEOUT_MS,
  READ_TIMEOUT_MS,
  RequestTimeoutError,
} from "@/lib/api/client";
import { ApiErrorResponse } from "@/lib/api/errors";
import type { KdfParams, Proposal } from "@/lib/api/types";
import { clientIdStore } from "@/lib/client-id";
import {
  adForNoteMeta,
  adForProposal,
  adForSnapshot,
  adForVaultDoc,
  decryptEnvelope,
  deriveKek,
  encryptEnvelope,
  fingerprintOf,
  noteIdForProposal,
  sharedKeyFor,
  unwrapContentKey,
} from "@/lib/crypto";
import { decodeBridges, decodeRules } from "@/lib/folders/vault-docs";
import { encodeMeta } from "@/lib/notes/sealed-meta";
import { createTestSessionStore } from "@/lib/session/store";
import { TransportLockedError } from "@/lib/transport/errors";
import { createHttpTransport } from "@/lib/transport/http";
import { createSealGate, type Decision, type SealGate } from "@/lib/transport/seal-gate";
import { createSealedVault, SHARING_WRITE_BUDGET_MS } from "@/lib/transport/sealed-vault";
import type { Transport } from "@/lib/transport/types";
import { asAnotherDevice } from "../../../support/web-locks";
import { APPROVAL_SECRET, type FakeServer, installFakeServer, reboundDoc } from "./fake-server";

const KDF: KdfParams = {
  algorithm: "argon2id",
  v: 19,
  t: 2,
  m: 19456,
  p: 1,
  salt: "AAECAwQFBgcICQoLDA0ODw==",
};
const SECRET = {
  passphrase: "correct horse battery staple",
  accountId: "ACRN-TEST-0001",
  kdfParams: KDF,
};

async function unlocked(): Promise<Transport> {
  const api = createApiClient({ sessionStore: createTestSessionStore(), clientIdStore });
  const t = createHttpTransport({ api, draftBackend: {} as never });
  await t.unlock(SECRET);
  return t;
}

function bridgeKey(fill: number): { b64: string; fingerprint: string } {
  const pk = new Uint8Array(32).fill(fill);
  const b64 = btoa(String.fromCharCode(...pk))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  return { b64, fingerprint: fingerprintOf(pk) };
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function intercept(answer: (method: string, path: string, body: unknown) => Response | null) {
  const spy = globalThis.fetch as unknown as MockInstance<typeof fetch>;
  const inner = spy.getMockImplementation();
  if (!inner) throw new Error("fake server not installed");
  spy.mockImplementation(async (input, init) => {
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    return answer(method, new URL(String(input)).pathname, body) ?? inner(input, init);
  });
}

/** Wrap the fake, to run something while a request is on its way. */
function around(
  wrap: (
    method: string,
    path: string,
    body: Record<string, unknown> | undefined,
    send: () => Promise<Response>,
  ) => Promise<Response>,
) {
  const spy = globalThis.fetch as unknown as MockInstance<typeof fetch>;
  const inner = spy.getMockImplementation();
  if (!inner) throw new Error("fake server not installed");
  spy.mockImplementation(async (input, init) => {
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    return wrap(method, new URL(String(input)).pathname, body, () => inner(input, init));
  });
}

/**
 * WebCrypto answers from its own thread, so on a busy machine a call can take
 * longer than any fixed number of event-loop turns. A test on fake timers that
 * moves the clock while one is out charges that wait to the code under test.
 * This counts the calls in flight; `settled()` returns once none is left and
 * the event loop has had a few turns to act on the answers. The spies go with
 * the suite's `vi.restoreAllMocks()`.
 */
function watchWebCrypto() {
  const inFlight = new Set<Promise<unknown>>();
  const subtle = globalThis.crypto.subtle;
  const methods = [
    "decrypt",
    "deriveBits",
    "deriveKey",
    "digest",
    "encrypt",
    "exportKey",
    "generateKey",
    "importKey",
    "sign",
    "verify",
  ] as const;
  for (const name of methods) {
    const real = (subtle[name] as (...args: unknown[]) => Promise<unknown>).bind(subtle);
    vi.spyOn(subtle, name).mockImplementation(((...args: unknown[]) => {
      const answer = real(...args);
      inFlight.add(answer);
      answer.then(
        () => inFlight.delete(answer),
        () => inFlight.delete(answer),
      );
      return answer;
    }) as never);
  }
  return {
    async settled() {
      for (;;) {
        for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
        if (inFlight.size === 0) return;
        await Promise.allSettled(inFlight);
      }
    },
  };
}

describe("the seal gate, on the fake server", () => {
  let server: FakeServer;
  let transport: Transport;

  beforeEach(async () => {
    server = installFakeServer(KDF);
    server.requireExactBridges();
    transport = await unlocked();
  });
  afterEach(() => {
    transport.lock();
    vi.restoreAllMocks();
  });

  async function approve(fill: number, id: string) {
    const k = bridgeKey(fill);
    server.addBridgeRequest({
      request_id: id,
      public_key: k.b64,
      fingerprint: k.fingerprint,
      label: id,
    });
    const r = await transport.bridges.find(k.fingerprint);
    return transport.bridges.approve(r as NonNullable<typeof r>, APPROVAL_SECRET);
  }

  async function contentKey(): Promise<Uint8Array> {
    const door = server.wraps[0];
    if (!door) throw new Error("the account has no door");
    const kek = await deriveKek(SECRET.passphrase, door.kdf_params);
    return unwrapContentKey(door.wrapped_key, kek, SECRET.accountId);
  }

  function editProposal(targetId: string, body: string, key: Uint8Array): Proposal {
    return {
      proposal_id: "prop_1",
      target_note_id: targetId,
      pairing_id: "pair_1",
      nonce: "",
      associated_data: "",
      status: "pending",
      created_at: "2026-10-08T00:00:00Z",
      resolved_at: null,
      resolution_reason_ciphertext: null,
      body_ciphertext: encryptEnvelope(
        new TextEncoder().encode(body),
        key,
        adForProposal("prop_1", "pair_1"),
      ),
    } as unknown as Proposal;
  }

  /** A server that stores whatever accept it is sent, recording the key. */
  function acceptEverything(): number[] {
    const keys: number[] = [];
    intercept((method, path, body) => {
      if (method !== "POST" || !path.endsWith("/proposals/prop_1/accept")) return null;
      keys.push(
        (body as { materialized_snapshot: { seal_key: number } }).materialized_snapshot.seal_key,
      );
      return json(200, { proposal_id: "prop_1", status: "accepted" });
    });
    return keys;
  }

  it("69: a lock and unlock in the same page keeps the shared key floor", async () => {
    const note = await transport.notes.createNote({ body: "x", path: "work/a" });
    await transport.folders.settings.set("work", "shared");
    await approve(0x61, "breq_a");
    const victim = await approve(0x62, "breq_b");
    const docsBefore = new Map([...server.docs].map(([k, v]) => [k, structuredClone(v)]));
    const rowBefore = structuredClone(server.notes.get(note.note_id));
    const bridgesBefore = structuredClone(server.bridges);
    await transport.bridges.revoke(victim.bridge_id);
    expect(server.sharedKeyVersion()).toBe(2);

    transport.lock();
    // A consistent rollback: documents, reported version, the note row and the
    // bridges, so the server itself no longer says a rotation is owed.
    for (const [k, v] of docsBefore) server.docs.set(k, v);
    Object.assign(server.notes.get(note.note_id) as object, rowBefore);
    server.bridges.splice(0, server.bridges.length, ...bridgesBefore);
    server.setSharedKeyVersion(1);
    await transport.unlock(SECRET);

    await expect(
      transport.notes.createNote({ body: "new secret", path: "work/new" }),
    ).rejects.toThrow(/older shared key/);
  });

  it("77: an accept after another tab's rotation lands under the new key, though this tab's notes list is stale", async () => {
    const key = await contentKey();
    const note = await transport.notes.createNote({ body: "x", path: "work/a" });
    await transport.folders.settings.set("work", "shared");
    const other = await unlocked();
    await other.notes.list();
    await other.notes.readBody(note.note_id);
    await approve(0x71, "breq_a");
    const victim = await approve(0x72, "breq_b");
    await transport.bridges.revoke(victim.bridge_id);
    // Documents only, not notes.
    await other.folders.settings.list();

    server.acceptsFor(note.note_id);
    await other.proposals.accept({
      proposal: editProposal(note.note_id, "edit", key),
      body: "edit",
    } as never);

    const row = server.notes.get(note.note_id);
    expect(row?.snapshot.seal_key).toBe(2);
    // This tab's own accept counts as a read under the new key.
    await other.notes.patchBody(note.note_id, {
      body: "typed",
      opCount: 2,
      previousSnapshotId: row?.snapshot.snapshot_id as string,
    });
    expect(row?.snapshot.seal_key).toBe(2);
    other.lock();
    key.fill(0);
  });

  it("82: a note listed with no metadata is not taken onto the shared key it names", async () => {
    const key = await contentKey();
    const note = await transport.notes.createNote({ body: "private", path: "x/a" });
    const row = server.notes.get(note.note_id);
    if (!row) throw new Error("note missing");
    row.meta = null;
    row.seal_key = 1;
    intercept((method, path) =>
      method === "POST" && path.endsWith("/notes/batch")
        ? json(500, { code: "internal", message: "no" })
        : null,
    );
    // A tab that never read the note: only the listing speaks for it.
    const other = await unlocked();
    await other.notes.list();
    const keys = acceptEverything();

    await other.proposals
      .accept({ proposal: editProposal(note.note_id, "edit", key), body: "edit" } as never)
      .catch(() => undefined);

    expect(keys).toEqual([0]);
    other.lock();
    key.fill(0);
  });

  it("104: a row listed with no metadata on another key keeps the metadata the server holds", async () => {
    const note = await transport.notes.createNote({ body: "private", path: "x/a" });
    const row = server.notes.get(note.note_id);
    if (!row) throw new Error("note missing");
    const sealed = row.meta;
    listedWithoutMeta(note.note_id, { seal_key: 1, access: "private" });
    const sent = server.calls.length;

    const listed = await transport.notes.list();
    for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 2));

    expect(listed.map((n) => n.note_id)).toContain(note.note_id);
    expect(batchedFor(sent, note.note_id).filter((n) => n.meta !== undefined)).toEqual([]);
    expect(row.meta).toBe(sealed);
  });

  it("104: a row listed with no metadata on another key starts no write of its own", async () => {
    const note = await transport.notes.createNote({ body: "private", path: "x/a" });
    listedWithoutMeta(note.note_id, { seal_key: 1, access: "private" });
    const sent = server.calls.length;

    await transport.notes.list();
    for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 2));

    // The list's access check reads the rules once. A write it started would read
    // them again, under the lock, to write nothing.
    const docReads = server.calls
      .slice(sent)
      .filter((c) => c.method === "GET" && c.path.endsWith("/vault-docs"));
    expect(docReads).toHaveLength(1);
  });

  /** Lists `noteId` with no metadata, plus `extra`, for every list read from now on. */
  function listedWithoutMeta(noteId: string, extra: Record<string, unknown> = {}) {
    around(async (method, path, _body, send) => {
      const res = await send();
      if (method !== "GET" || !path.endsWith("/account/notes")) return res;
      const rows = (await res.json()) as Array<{ note_id: string }>;
      return json(
        200,
        rows.map((r) => (r.note_id === noteId ? { ...r, ...extra, meta: null } : r)),
      );
    });
  }

  /** What batches sent after call `from` carried for `noteId`. */
  function batchedFor(from: number, noteId: string) {
    return server.calls
      .slice(from)
      .filter((c) => c.method === "POST" && c.path.endsWith("/notes/batch"))
      .flatMap((c) => (c.body?.notes as Array<{ note_id: string; meta?: string }>) ?? [])
      .filter((n) => n.note_id === noteId);
  }

  it("104: a rule change on another folder does not re-seal a row listed with no metadata", async () => {
    const note = await transport.notes.createNote({ body: "private", path: "x/a" });
    await transport.notes.createNote({ body: "other", path: "y/b" });
    const row = server.notes.get(note.note_id);
    if (!row) throw new Error("note missing");
    const sealed = row.meta;
    listedWithoutMeta(note.note_id, { seal_key: 1, access: "private" });
    await transport.notes.list();
    const sent = server.calls.length;

    await transport.folders.settings.set("y", "shared");

    expect(batchedFor(sent, note.note_id)).toEqual([]);
    expect(row.meta).toBe(sealed);
  });

  it("104: a rotation that meets a shared row listed with no metadata moves nothing", async () => {
    const note = await transport.notes.createNote({ body: "x", path: "work/a" });
    await transport.folders.settings.set("work", "shared");
    await approve(0x8a, "breq_a");
    const victim = await approve(0x8b, "breq_b");
    const row = server.notes.get(note.note_id);
    if (!row) throw new Error("note missing");
    const sealed = row.meta;
    listedWithoutMeta(note.note_id);
    await transport.notes.list();
    const sent = server.calls.length;

    await expect(transport.bridges.revoke(victim.bridge_id)).rejects.toThrow(/did not finish/);

    // Refused here, not left to a server that might take a rotation leaving it behind.
    const rotations = server.calls
      .slice(sent)
      .filter((c) => c.method === "POST" && c.body?.rotation !== undefined);
    expect(rotations).toEqual([]);
    expect(batchedFor(sent, note.note_id)).toEqual([]);
    expect(server.sharedKeyVersion()).toBe(1);
    expect(row.meta).toBe(sealed);
  });

  it("84: details changed on an unreadable bridge note are not sealed under the shared key", async () => {
    const note = await transport.notes.createNote({ body: "x", path: "work/x" });
    await transport.folders.settings.set("work", "shared");
    server.markBridgeCreated(note.note_id);
    const row = server.notes.get(note.note_id);
    if (!row) throw new Error("note missing");
    row.snapshot = { ...row.snapshot, payload: "bm90IGFuIGVudmVsb3Bl" };
    await transport.notes.list();
    await transport.folders.settings.set("work", null);
    expect(server.notes.get(note.note_id)?.seal_key).toBe(1);
    const sent = server.calls.length;

    await expect(
      transport.notes.updateMetadata(note.note_id, {
        frontmatter: { secret: "new private detail" },
      }),
    ).rejects.toThrow(/could not be opened/);

    const metaWrites = server.calls
      .slice(sent)
      .filter((c) => c.method === "POST" && c.path.endsWith("/notes/batch"))
      .flatMap((c) => (c.body?.notes as Array<{ note_id: string; meta?: string }>) ?? [])
      .filter((n) => n.note_id === note.note_id && n.meta !== undefined);
    expect(metaWrites).toEqual([]);
  });

  it("85: a fresher listing that un-shares a note outranks the key its body was read under", async () => {
    const key = await contentKey();
    const note = await transport.notes.createNote({ body: "x", path: "work/a" });
    await transport.folders.settings.set("work", "shared");
    const other = await unlocked();
    await other.notes.list();
    await other.notes.readBody(note.note_id);
    await transport.folders.settings.set("work", null);
    expect(server.notes.get(note.note_id)?.seal_key).toBe(0);
    await other.notes.list();
    await other.folders.settings.list();
    const keys = acceptEverything();

    await other.proposals
      .accept({ proposal: editProposal(note.note_id, "edit", key), body: "edit" } as never)
      .catch(() => undefined);

    expect(keys).toEqual([0]);
    other.lock();
    key.fill(0);
  });

  it("88: a bridge approved while a rotation is owed is given the next key", async () => {
    await transport.notes.createNote({ body: "x", path: "work/a" });
    await transport.folders.settings.set("work", "shared");
    await approve(0x81, "breq_a");
    const victim = await approve(0x82, "breq_b");
    let failRotation = true;
    intercept((method, path, body) => {
      if (method !== "POST" || !path.endsWith("/notes/batch")) return null;
      if ((body as { rotation?: unknown }).rotation !== undefined && failRotation) {
        failRotation = false;
        return json(500, { code: "internal", message: "down" });
      }
      return null;
    });
    await expect(transport.bridges.revoke(victim.bridge_id)).rejects.toThrow(/did not finish/);

    const fresh = await approve(0x83, "breq_c");

    expect(server.bridges.find((b) => b.bridge_id === fresh.bridge_id)?.shared_key_version).toBe(2);
  });

  it("a bridge approved while a rotation is owed is kept in the rotations after it", async () => {
    await transport.notes.createNote({ body: "x", path: "work/a" });
    await transport.folders.settings.set("work", "shared");
    const kept = await approve(0x84, "breq_a");
    const victim = await approve(0x85, "breq_b");
    let failRotation = true;
    intercept((method, path, body) => {
      if (method !== "POST" || !path.endsWith("/notes/batch")) return null;
      if ((body as { rotation?: unknown }).rotation !== undefined && failRotation) {
        failRotation = false;
        return json(500, { code: "internal", message: "down" });
      }
      return null;
    });
    await expect(transport.bridges.revoke(victim.bridge_id)).rejects.toThrow(/did not finish/);
    const fresh = await approve(0x86, "breq_c");
    expect(server.sharedKeyVersion()).toBe(2);

    await transport.bridges.revoke(kept.bridge_id);

    expect(server.sharedKeyVersion()).toBe(3);
    const wrapped = server.bridges.find((b) => b.bridge_id === fresh.bridge_id);
    expect(wrapped?.shared_key_version).toBe(3);
  });

  it("a rotation that cannot land refuses the approve before anything is pinned or wrapped", async () => {
    await transport.notes.createNote({ body: "x", path: "work/a" });
    await transport.folders.settings.set("work", "shared");
    const victim = await approve(0x87, "breq_a");
    intercept((method, path, body) => {
      if (method !== "POST" || !path.endsWith("/notes/batch")) return null;
      return (body as { rotation?: unknown }).rotation !== undefined
        ? json(500, { code: "internal", message: "down" })
        : null;
    });
    await expect(transport.bridges.revoke(victim.bridge_id)).rejects.toThrow(/did not finish/);
    const pins = server.docs.get("bridges");
    const k = bridgeKey(0x88);
    server.addBridgeRequest({
      request_id: "breq_b",
      public_key: k.b64,
      fingerprint: k.fingerprint,
      label: "breq_b",
    });
    const request = await transport.bridges.find(k.fingerprint);

    await expect(
      transport.bridges.approve(request as NonNullable<typeof request>, APPROVAL_SECRET),
    ).rejects.toMatchObject({ status: 500 });

    expect(server.bridges.some((b) => b.public_key === k.b64)).toBe(false);
    expect(server.docs.get("bridges")).toEqual(pins);
  });

  it("90: a save is not sealed under an older key than the notes list names", async () => {
    const note = await transport.notes.createNote({ body: "x", path: "work/a" });
    await transport.folders.settings.set("work", "shared");
    const other = await unlocked();
    await other.notes.list();
    const opened = await other.notes.readBody(note.note_id);
    await approve(0x91, "breq_a");
    const victim = await approve(0x92, "breq_b");
    await transport.bridges.revoke(victim.bridge_id);
    // Notes only: the listing names key 2, the documents are not re-read.
    await other.notes.list();
    const saves: number[] = [];
    intercept((method, path, body) => {
      if (method !== "PATCH" || !path.endsWith(`/notes/${note.note_id}`)) return null;
      saves.push((body as { snapshot: { seal_key: number } }).snapshot.seal_key);
      return null;
    });

    await expect(
      other.notes.patchBody(note.note_id, {
        body: "typed",
        opCount: opened.opCount + 1,
        previousSnapshotId: opened.snapshotId,
      }),
    ).rejects.toMatchObject({ status: 409 });

    expect(saves).not.toContain(1);
    other.lock();
  });

  /** Tab `other` has read a shared note under key 1; this tab rotated to 2. */
  async function readBeforeAnotherTabsRotation() {
    const note = await transport.notes.createNote({ body: "x", path: "work/a" });
    await transport.folders.settings.set("work", "shared");
    const other = await unlocked();
    await other.notes.list();
    const opened = await other.notes.readBody(note.note_id);
    await approve(0xa1, "breq_a");
    const victim = await approve(0xa2, "breq_b");
    await transport.bridges.revoke(victim.bridge_id);
    await other.notes.list();
    return { note, other, opened };
  }

  it("a refused save stays refused until the note is read again, then lands under the new key", async () => {
    const { note, other, opened } = await readBeforeAnotherTabsRotation();
    const save = (previousSnapshotId: string, opCount: number) =>
      other.notes.patchBody(note.note_id, { body: "typed", opCount, previousSnapshotId });

    await expect(save(opened.snapshotId, opened.opCount + 1)).rejects.toMatchObject({
      status: 409,
    });
    // A second try without reading is not moved forward on its own.
    await expect(save(opened.snapshotId, opened.opCount + 1)).rejects.toMatchObject({
      status: 409,
    });
    expect(server.calls.filter((c) => c.method === "PATCH")).toEqual([]);

    const again = await other.notes.readBody(note.note_id);
    await save(again.snapshotId, again.opCount + 1);

    expect(server.notes.get(note.note_id)?.snapshot.seal_key).toBe(2);
    other.lock();
  });

  it("a note just created in a shared folder saves under the shared key, with no listing first", async () => {
    await transport.notes.createNote({ body: "x", path: "work/a" });
    await transport.folders.settings.set("work", "shared");
    const note = await transport.notes.createNote({ body: "y", path: "work/b" });
    const head = server.notes.get(note.note_id)?.snapshot.snapshot_id as string;

    await transport.notes.patchBody(note.note_id, {
      body: "typed",
      opCount: 1,
      previousSnapshotId: head,
    });

    expect(server.notes.get(note.note_id)?.snapshot.seal_key).toBe(1);
    expect(server.notes.get(note.note_id)?.snapshot.snapshot_id).not.toBe(head);
  });

  it("a create answer that names a shared key is not taken as opened by the next listing", async () => {
    const spy = globalThis.fetch as unknown as MockInstance<typeof fetch>;
    const inner = spy.getMockImplementation();
    if (!inner) throw new Error("fake server not installed");
    spy.mockImplementation(async (input, init) => {
      const res = await inner(input, init);
      if (init?.method !== "POST" || !String(input).endsWith("/notes")) return res;
      return json(201, { ...(await res.json()), seal_key: 1 });
    });
    const note = await transport.notes.createNote({ body: "private", path: "x/a" });
    const row = server.notes.get(note.note_id);
    if (!row) throw new Error("note missing");
    row.seal_key = 1;
    await transport.notes.list();
    const sent = server.calls.length;

    await transport.notes
      .updateMetadata(note.note_id, { frontmatter: { secret: "detail" } })
      .catch(() => undefined);

    // The row no longer opens, so it is listed only for removal and nothing is sealed.
    expect(server.calls.slice(sent).filter((c) => c.path === "/notes/batch")).toEqual([]);
    expect(await transport.notes.list()).toEqual([
      expect.objectContaining({ note_id: note.note_id, unreadable: true, path: null }),
    ]);
  });

  it("re-plans a batch when the shared key moves while its heads are fetched", async () => {
    await transport.notes.createNote({ body: "x", path: "work/a" });
    const note = await transport.notes.createNote({ body: "y", path: "more/b" });
    await transport.folders.settings.set("work", "shared");
    const other = await unlocked();
    await approve(0xb1, "breq_a");
    const victim = await approve(0xb2, "breq_b");
    let moved = false;
    const spy = globalThis.fetch as unknown as MockInstance<typeof fetch>;
    const inner = spy.getMockImplementation();
    if (!inner) throw new Error("fake server not installed");
    const keys: unknown[] = [];
    spy.mockImplementation(async (input, init) => {
      const path = new URL(String(input)).pathname;
      const method = init?.method ?? "GET";
      if (!moved && method === "GET" && path.endsWith(`/notes/${note.note_id}`)) {
        moved = true;
        // Another device rotates, and this tab's list sees it mid-plan.
        await asAnotherDevice(() => other.bridges.revoke(victim.bridge_id));
        await transport.notes.list();
      }
      if (method === "POST" && path.endsWith("/notes/batch")) {
        const sent = JSON.parse(String(init?.body)) as {
          notes: Array<{ note_id: string; seal_key?: number }>;
        };
        keys.push(...sent.notes.filter((n) => n.note_id === note.note_id).map((n) => n.seal_key));
      }
      return inner(input, init);
    });

    await transport.folders.settings.set("more", "shared");

    expect(moved).toBe(true);
    expect(keys).toEqual([2]);
    expect(server.notes.get(note.note_id)?.seal_key).toBe(2);
    other.lock();
  });

  it("a create answer that names a shared key does not decide the next save's key", async () => {
    const spy = globalThis.fetch as unknown as MockInstance<typeof fetch>;
    const inner = spy.getMockImplementation();
    if (!inner) throw new Error("fake server not installed");
    spy.mockImplementation(async (input, init) => {
      const res = await inner(input, init);
      if (init?.method !== "POST" || !String(input).endsWith("/notes")) return res;
      return json(201, { ...(await res.json()), seal_key: 1 });
    });
    const note = await transport.notes.createNote({ body: "private", path: "x/a" });
    const head = server.notes.get(note.note_id)?.snapshot.snapshot_id as string;

    await transport.notes.patchBody(note.note_id, {
      body: "typed",
      opCount: 1,
      previousSnapshotId: head,
    });

    expect(server.notes.get(note.note_id)?.snapshot.snapshot_id).not.toBe(head);
    expect(server.notes.get(note.note_id)?.snapshot.seal_key).toBe(0);
  });

  describe("a note whose path already holds a C1 control", () => {
    // Allowed by the browser before both sides refused C1, so a live note can hold one.
    const C1_PATH = "work/a\u0085";

    async function heldWithC1(): Promise<string> {
      const note = await transport.notes.createNote({ body: "x", path: "work/a" });
      const row = server.notes.get(note.note_id);
      if (!row) throw new Error("note missing");
      const key = await contentKey();
      row.meta = encryptEnvelope(
        encodeMeta({ path: C1_PATH, frontmatter: {}, structure: null }, C1_PATH),
        key,
        adForNoteMeta(note.note_id),
      );
      row.meta_version += 1;
      key.fill(0);
      const listed = (await transport.notes.list()).find((n) => n.note_id === note.note_id);
      expect(listed?.path).toBe(C1_PATH);
      return note.note_id;
    }

    async function pathOn(id: string): Promise<string | null> {
      const row = server.notes.get(id);
      if (!row?.meta) throw new Error("note missing");
      const key = await contentKey();
      const sealKey = row.seal_key ?? 0;
      const opened = decryptEnvelope(
        row.meta,
        sealKey === 0 ? key : sharedKeyFor(key, sealKey),
        adForNoteMeta(id),
      );
      key.fill(0);
      return (JSON.parse(new TextDecoder().decode(opened)) as { path: string | null }).path;
    }

    it("is re-sealed when its folder is shared and when the key rotates", async () => {
      const id = await heldWithC1();
      await transport.folders.settings.set("work", "shared");
      expect(server.notes.get(id)?.seal_key).toBe(1);
      await approve(0x91, "breq_c1_a");
      const victim = await approve(0x92, "breq_c1_b");

      await transport.bridges.revoke(victim.bridge_id);

      expect(server.sharedKeyVersion()).toBe(2);
      expect(server.notes.get(id)?.seal_key).toBe(2);
      expect(await pathOn(id)).toBe(C1_PATH);
    });

    it("moves with its folder", async () => {
      const id = await heldWithC1();

      await transport.folders.dirs.move("work", "team");

      expect(await pathOn(id)).toBe("team/a\u0085");
    });

    it("cannot be renamed to another path that adds one", async () => {
      const note = await transport.notes.createNote({ body: "x", path: "work/b" });

      await expect(
        transport.notes.updateMetadata(note.note_id, { path: "work/b\u0085" }),
      ).rejects.toThrow(/control characters/);
    });
  });

  it("75: a create the server refuses because a rotation is owed rotates, then lands", async () => {
    await transport.notes.createNote({ body: "x", path: "work/a" });
    await transport.folders.settings.set("work", "shared");
    const victim = await approve(0xa1, "breq_a");
    await approve(0xa2, "breq_b");
    // Another tab's revoke: this tab has not been told, and only the server's
    // own check stands in the way.
    const row = server.bridges.find((b) => b.bridge_id === victim.bridge_id);
    if (!row) throw new Error("bridge missing");
    row.revoked_at = "2026-11-02T00:00:00Z";

    const created = await transport.notes.createNote({ body: "new", path: "work/new" });

    expect(server.sharedKeyVersion()).toBe(2);
    expect(server.notes.get(created.note_id)?.seal_key).toBe(2);
  });

  it("a private create while the server owes a rotation lands, with no rotation", async () => {
    await transport.notes.createNote({ body: "x", path: "work/a" });
    await transport.folders.settings.set("work", "shared");
    const victim = await approve(0xa3, "breq_a");
    await approve(0xa4, "breq_b");
    const row = server.bridges.find((b) => b.bridge_id === victim.bridge_id);
    if (!row) throw new Error("bridge missing");
    row.revoked_at = "2026-11-02T00:00:00Z";

    const open = await transport.notes.createNote({ body: "mine", path: "x/new" });

    expect(server.notes.get(open.note_id)?.seal_key).toBe(0);
    expect(server.sharedKeyVersion()).toBe(1);
  });

  describe("rule Q: a note this page cannot read stays where it is", () => {
    /** A note filed under the shared key whose metadata opens and will not decode. */
    async function undecodable(
      id: string,
      fields: Record<string, unknown>,
      from: "bridge" | "row" = "bridge",
    ) {
      const key = await contentKey();
      server.notes.set(id, {
        note_id: id,
        meta: encryptEnvelope(
          new TextEncoder().encode(JSON.stringify({ v: 1, ...fields })),
          sharedKeyFor(key, 1),
          adForNoteMeta(id),
        ),
        meta_version: 1,
        access: "shared",
        seal_key: 1,
        deleted_at: null,
        updated_at: "2026-11-03T00:00:00Z",
        snapshot: { snapshot_id: "s_1", payload: "", op_count: 0, seal_key: 1 },
        ...(from === "bridge"
          ? { origin: { pairing_id: "pair_bridge" }, level_confirmed: false }
          : {}),
      });
      key.fill(0);
    }

    it("62: a bridge note whose metadata will not decode is listed as unreadable, for removal", async () => {
      await undecodable("note_planted", { path: "journal/x" });

      const listed = (await transport.notes.list()).find((n) => n.note_id === "note_planted");

      expect(listed).toMatchObject({ unreadable: true, landed_outside_trusted: true, path: null });
      await expect(transport.notes.keep("note_planted")).rejects.toThrow(/could not be opened/);
      await transport.notes.delete("note_planted");
      expect(server.notes.get("note_planted")).toMatchObject({ access: "shared", seal_key: 1 });
      expect(server.notes.get("note_planted")?.deleted_at).not.toBeNull();
    });

    it("metadata that will not decode on a note with no origin is listed as unreadable too", async () => {
      await undecodable("note_plain", { path: "work/x", frontmatter: {} }, "row");

      const listed = (await transport.notes.list()).find((n) => n.note_id === "note_plain");

      expect(listed).toMatchObject({ unreadable: true });
      expect(listed?.landed_outside_trusted).toBeUndefined();
    });

    it("metadata that will not open, on a private note no bridge filed, is still left out", async () => {
      await undecodable("note_junk", { path: "work/x" }, "row");
      const row = server.notes.get("note_junk");
      if (!row) throw new Error("note missing");
      Object.assign(row, { meta: "bm90IGFuIGVudmVsb3Bl", access: "private", seal_key: 0 });

      const listed = await transport.notes.list();

      expect(listed.map((n) => n.note_id)).not.toContain("note_junk");
    });

    it("178: junk metadata on a shared note no bridge filed is listed for removal, then a rotation lands", async () => {
      const note = await transport.notes.createNote({ body: "x", path: "work/a" });
      await transport.folders.settings.set("work", "shared");
      const victim = await approve(0xa7, "breq_junk_row");
      await undecodable("note_junk", { path: "work/x" }, "row");
      const row = server.notes.get("note_junk");
      if (!row) throw new Error("note missing");
      row.meta = "bm90IGFuIGVudmVsb3Bl";

      const listed = (await transport.notes.list()).find((n) => n.note_id === "note_junk");
      expect(listed).toMatchObject({ unreadable: true, path: null, frontmatter: {} });
      expect(listed?.landed_outside_trusted).toBeUndefined();
      await expect(transport.bridges.revoke(victim.bridge_id)).rejects.toThrow(
        /A note could not be opened to move it to the new key\. Remove it in the review queue/,
      );

      await transport.notes.delete("note_junk");
      await transport.notes.createNote({ body: "shared", path: "work/b" });

      expect(server.sharedKeyVersion()).toBe(2);
      expect(server.notes.get(note.note_id)?.seal_key).toBe(2);
      expect(server.notes.get("note_junk")?.deleted_at).not.toBeNull();
    });

    describe("133: a live note a bridge filed that will not open", () => {
      /** A note a connected bridge filed, with metadata no key opens. */
      async function unopenable(id: string, fields: Record<string, unknown> = {}) {
        await undecodable(id, { path: "work/x" });
        const row = server.notes.get(id);
        if (!row) throw new Error("note missing");
        row.meta = "bm90IGFuIGVudmVsb3Bl";
        Object.assign(row, fields);
        return row;
      }

      it("is listed as unreadable with Remove only, and nothing is written over it", async () => {
        const row = await unopenable("note_planted");
        const sealed = row.meta;

        const listed = (await transport.notes.list()).find((n) => n.note_id === "note_planted");

        expect(listed).toMatchObject({
          unreadable: true,
          landed_outside_trusted: true,
          path: null,
          origin: { pairing_id: "pair_bridge" },
        });
        await expect(transport.notes.keep("note_planted")).rejects.toThrow(/could not be opened/);
        await expect(
          transport.notes.updateMetadata("note_planted", { path: "work/y" }),
        ).rejects.toThrow(/could not be opened/);
        expect(row).toMatchObject({ meta: sealed, level_confirmed: false, seal_key: 1 });
      });

      it("stops a revoke's rotation only until it is removed, then the rotation lands", async () => {
        const note = await transport.notes.createNote({ body: "x", path: "work/a" });
        await transport.folders.settings.set("work", "shared");
        const victim = await approve(0xa6, "breq_planter");
        await unopenable("note_planted");

        await expect(transport.bridges.revoke(victim.bridge_id)).rejects.toThrow(
          /A note could not be opened to move it to the new key\. Remove it in the review queue/,
        );
        expect(server.sharedKeyVersion()).toBe(1);
        await expect(
          transport.notes.createNote({ body: "shared", path: "work/refused" }),
        ).rejects.toThrow(/could not be opened to move it/);

        const listed = (await transport.notes.list()).find((n) => n.note_id === "note_planted");
        expect(listed?.unreadable).toBe(true);
        await transport.notes.delete("note_planted");

        const shared = await transport.notes.createNote({ body: "shared", path: "work/b" });
        expect(server.sharedKeyVersion()).toBe(2);
        expect(server.notes.get(shared.note_id)?.seal_key).toBe(2);
        expect(server.notes.get(note.note_id)?.seal_key).toBe(2);
        expect(server.notes.get("note_planted")?.deleted_at).not.toBeNull();
      });

      it("once removed it leaves the lists, since nothing about it can be read", async () => {
        await unopenable("note_planted");
        await transport.notes.list();
        await transport.notes.delete("note_planted");

        const all = await transport.notes.list({ include_deleted: true });

        expect(all.map((n) => n.note_id)).not.toContain("note_planted");
      });

      it("the key a row names counts for nothing: not the floor, not a seal", async () => {
        const row = await unopenable("note_invented", {
          seal_key: 99,
          origin: { pairing_id: "x" },
        });
        await transport.notes.list();
        await transport.folders.settings.set("work", "shared");

        const shared = await transport.notes.createNote({ body: "shared", path: "work/b" });

        expect(server.notes.get(shared.note_id)?.seal_key).toBe(1);
        expect(row.seal_key).toBe(99);
      });

      it("an accept on it is refused here, with nothing sent", async () => {
        await unopenable("note_planted");
        await transport.notes.list();
        const keys = acceptEverything();
        const key = await contentKey();
        const item = { proposal: editProposal("note_planted", "x", key), body: "x" } as never;
        key.fill(0);

        await expect(transport.proposals.accept(item)).rejects.toThrow(/could not be opened/);

        expect(keys).toEqual([]);
      });

      it("a row naming a key past what the derivation takes is listed the same", async () => {
        await unopenable("note_invented", { seal_key: 2 ** 32 + 1 });

        const listed = (await transport.notes.list()).find((n) => n.note_id === "note_invented");

        expect(listed?.unreadable).toBe(true);
      });

      // Spec 178: one live on a shared key stays listed, since a rotation must move it.
      const unshared = { access: "private", seal_key: 0 };
      it.each([
        ["no longer waiting for this browser, and private", { level_confirmed: true, ...unshared }],
        ["in the trash", { deleted_at: "2026-11-03T00:00:00Z" }],
        ["with no bridge named, and private", { origin: undefined, ...unshared }],
      ])("is left out when it is %s, also after it was listed", async (_, fields) => {
        const row = await unopenable("note_planted");
        await transport.notes.list();
        Object.assign(row, fields);

        const listed = await transport.notes.list({ include_deleted: true });

        expect(listed.map((n) => n.note_id)).not.toContain("note_planted");
      });

      it("178: is listed for removal when it is no longer waiting, while it is on a shared key", async () => {
        const row = await unopenable("note_planted");
        await transport.notes.list();
        row.level_confirmed = true;

        const listed = (await transport.notes.list()).find((n) => n.note_id === "note_planted");

        expect(listed).toMatchObject({ unreadable: true, path: null });
        expect(listed?.landed_outside_trusted).toBeUndefined();
      });

      it("once it opens it is an ordinary note again", async () => {
        const row = await unopenable("note_planted");
        await transport.notes.list();
        const key = await contentKey();
        row.meta = encryptEnvelope(
          new TextEncoder().encode(
            JSON.stringify({ v: 1, path: "work/x", frontmatter: {}, structure: null }),
          ),
          sharedKeyFor(key, 1),
          adForNoteMeta("note_planted"),
        );
        key.fill(0);

        const listed = (await transport.notes.list()).find((n) => n.note_id === "note_planted");

        expect(listed?.unreadable).toBeUndefined();
        expect(listed?.path).toBe("work/x");
      });
    });

    it("every other change lands, and nothing is written over undecodable metadata", async () => {
      const mine = await transport.notes.createNote({ body: "mine", path: "work/a" });
      await undecodable("note_planted", { path: "work/x" });
      const sealed = server.notes.get("note_planted")?.meta;
      await transport.notes.list();

      await transport.folders.settings.set("work", "shared");
      await transport.notes.updateMetadata(mine.note_id, { path: "work/b" });
      await transport.folders.settings.set("work", null);
      await transport.notes.list();

      expect(server.notes.get(mine.note_id)).toMatchObject({ access: "private", seal_key: 0 });
      expect(server.notes.get("note_planted")).toMatchObject({
        access: "shared",
        seal_key: 1,
        meta: sealed,
        level_confirmed: false,
      });
    });

    it("a rename of a shared note with undecodable metadata is refused", async () => {
      await undecodable("note_planted", { path: "work/x" });
      await transport.notes.list();

      await expect(
        transport.notes.updateMetadata("note_planted", { path: "work/y" }),
      ).rejects.toThrow(/could not be opened/);
    });

    it("a rotation names it until it is removed, then finishes", async () => {
      await transport.notes.createNote({ body: "x", path: "work/a" });
      await transport.folders.settings.set("work", "shared");
      const victim = await approve(0xa5, "breq_a");
      await undecodable("note_planted", { path: "work/x" });
      await transport.notes.list();

      await expect(transport.bridges.revoke(victim.bridge_id)).rejects.toThrow(
        /could not be opened to move it to the new key/,
      );
      expect(server.sharedKeyVersion()).toBe(1);

      await transport.notes.delete("note_planted");
      const shared = await transport.notes.createNote({ body: "shared", path: "work/b" });
      expect(server.sharedKeyVersion()).toBe(2);
      expect(server.notes.get(shared.note_id)?.seal_key).toBe(2);
    });

    it("undecodable metadata on the content key is not written over", async () => {
      const key = await contentKey();
      const sealed = encryptEnvelope(
        new TextEncoder().encode(JSON.stringify({ v: 2, path: "newer/client", extra: true })),
        key,
        adForNoteMeta("note_newer"),
      );
      key.fill(0);
      server.notes.set("note_newer", {
        note_id: "note_newer",
        meta: sealed,
        meta_version: 1,
        access: "private",
        seal_key: 0,
        deleted_at: null,
        updated_at: "2026-11-03T00:00:00Z",
        snapshot: { snapshot_id: "s_1", payload: "", op_count: 0, seal_key: 0 },
      });
      await transport.notes.list();

      await expect(
        transport.notes.updateMetadata("note_newer", { frontmatter: { b: 2 } }),
      ).rejects.toThrow(/could not be opened/);

      expect(server.notes.get("note_newer")?.meta).toBe(sealed);
      const listed = (await transport.notes.list()).find((n) => n.note_id === "note_newer");
      expect(listed?.unreadable).toBe(true);
    });

    it("a quarantined note the person shares again, once its head opens, saves again", async () => {
      const bad = await transport.notes.createNote({ body: "bad", path: "work/b" });
      await transport.folders.settings.set("work", "shared");
      const row = server.notes.get(bad.note_id);
      if (!row) throw new Error("note missing");
      const good = row.snapshot;
      row.snapshot = { ...good, payload: "bm90IGFuIGVudmVsb3Bl" };
      await transport.folders.settings.set("work", null);
      await transport.notes.list();
      expect(row.access).toBe("shared");

      await transport.folders.settings.set("work", "shared");
      row.snapshot = good;
      const listed = (await transport.notes.list()).find((n) => n.note_id === bad.note_id);
      expect(listed?.unreadable).toBeUndefined();
      const read = await transport.notes.readBody(bad.note_id);

      await transport.notes.patchBody(bad.note_id, {
        body: "typed",
        opCount: read.opCount + 1,
        previousSnapshotId: read.snapshotId,
      });
      expect(row.snapshot.seal_key).toBe(1);
    });

    it("a quarantined note another device took back stops showing as unreadable", async () => {
      const bad = await transport.notes.createNote({ body: "bad", path: "work/b" });
      await transport.folders.settings.set("work", "shared");
      const row = server.notes.get(bad.note_id);
      if (!row) throw new Error("note missing");
      const good = row.snapshot;
      row.snapshot = { ...good, payload: "bm90IGFuIGVudmVsb3Bl" };
      await transport.folders.settings.set("work", null);
      row.snapshot = good;
      const other = await unlocked();
      await other.notes.list();
      await vi.waitFor(() => expect(row.seal_key).toBe(0));
      other.lock();

      const listed = (await transport.notes.list()).find((n) => n.note_id === bad.note_id);

      expect(listed?.unreadable).toBeUndefined();
    });

    describe("what does not lift a head quarantine", () => {
      /** A note un-shared with a junk head, so it is stuck on key 1. */
      async function quarantined() {
        const bad = await transport.notes.createNote({ body: "bad", path: "work/b" });
        await transport.folders.settings.set("work", "shared");
        const sharedRules = server.docs.get("access_rules");
        const row = server.notes.get(bad.note_id);
        if (!row) throw new Error("note missing");
        let junk = true;
        around(async (method, path, _body, send) => {
          const res = await send();
          if (!junk || method !== "GET" || !path.endsWith(`/notes/${bad.note_id}`)) return res;
          return json(200, { ...(await res.json()), ciphertext: "bm90IGFuIGVudmVsb3Bl" });
        });
        await transport.folders.settings.set("work", null);
        junk = false;
        const read = await transport.notes.readBody(bad.note_id, { fresh: true });
        const save = () =>
          transport.notes.patchBody(bad.note_id, {
            body: "typed after the un-share",
            opCount: read.opCount + 1,
            previousSnapshotId: read.snapshotId,
          });
        await expect(save()).rejects.toThrow(/could not be opened/);
        /** Serve the rules as they were when the note was shared. */
        const replayRules = () => {
          let on = true;
          around(async (method, path, _body, send) => {
            const res = await send();
            if (!on || method !== "GET" || !path.endsWith("/vault-docs")) return res;
            const docs = (await res.json()) as Array<{
              name: string;
              payload: string;
              version: number;
            }>;
            const out = [];
            for (const d of docs) {
              out.push(
                d.name === "access_rules" && sharedRules
                  ? {
                      ...d,
                      ...(await reboundDoc(server, SECRET, "access_rules", sharedRules, d.version)),
                    }
                  : d,
              );
            }
            return json(200, out);
          });
          return () => {
            on = false;
          };
        };
        return { row, save, replayRules, junkHead: (on: boolean) => (junk = on) };
      }
      const failBatches = () =>
        around(async (method, path, _body, send) =>
          method === "POST" && path.endsWith("/notes/batch")
            ? json(500, { code: "server_error", message: "no" })
            : send(),
        );
      const quiet = async () => {
        for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 2));
      };
      /** Rules that will not open stop a list's access check, which would
       *  otherwise quarantine the note again and hide what a listing did. */
      const noAccessCheck = () =>
        around(async (method, path, _body, send) => {
          const res = await send();
          if (method !== "GET" || !path.endsWith("/vault-docs")) return res;
          const docs = (await res.json()) as Array<{ name: string; payload: string }>;
          return json(
            200,
            docs.map((d) =>
              d.name === "access_rules" ? { ...d, payload: "bm90IGFuIGVudmVsb3Bl" } : d,
            ),
          );
        });

      /** Another device takes the note back: its row is healthy, on key 0. */
      async function takenBack(q: Awaited<ReturnType<typeof quarantined>>) {
        const other = await unlocked();
        await other.notes.list();
        await vi.waitFor(() => expect(q.row.seal_key).toBe(0));
        other.lock();
        await transport.notes.list();
      }

      it("132: a rename that also re-seals to another shared key is refused", async () => {
        const q = await quarantined();
        const replayedRow = structuredClone(q.row);
        await approve(0xd1, "breq_a");
        const victim = await approve(0xd2, "breq_b");
        await transport.bridges.revoke(victim.bridge_id);
        expect(server.sharedKeyVersion()).toBe(2);
        // The row and the rules as they were at key 1, under floor 2. The list's own
        // access check cannot open the head, so it leaves the row where it is.
        Object.assign(q.row, replayedRow);
        q.replayRules();
        q.junkHead(true);
        await transport.notes.list();
        await quiet();
        q.junkHead(false);
        expect(q.row.seal_key).toBe(1);
        const sent = server.calls.length;

        await expect(
          transport.notes.updateMetadata(q.row.note_id, { path: "work/renamed-secretly" }),
        ).rejects.toThrow(/could not be opened/);

        const key = sharedKeyFor(await contentKey(), 2);
        const paths = server.calls
          .slice(sent)
          .filter((c) => c.method === "POST" && c.path.endsWith("/notes/batch"))
          .flatMap((c) => (c.body?.notes as Array<{ note_id: string; meta?: string }>) ?? [])
          .filter((n) => n.note_id === q.row.note_id && typeof n.meta === "string")
          .flatMap((n) => {
            try {
              const plain = decryptEnvelope(n.meta as string, key, adForNoteMeta(n.note_id));
              return [JSON.parse(new TextDecoder().decode(plain)).path];
            } catch {
              return [];
            }
          });
        expect(paths).not.toContain("work/renamed-secretly");
        key.fill(0);
      });

      it("a take-back answered 200 and never applied", async () => {
        const q = await quarantined();
        around(async (method, path, body, send) =>
          method === "POST" && path.endsWith("/notes/batch")
            ? json(200, {
                notes: (body?.notes as Array<{ note_id: string; expected_version: number }>).map(
                  (n) => ({ note_id: n.note_id, meta_version: n.expected_version + 1 }),
                ),
                docs: [],
              })
            : send(),
        );
        await transport.notes.list();
        await quiet();
        noAccessCheck();
        await transport.notes.list();
        await quiet();
        expect(q.row.seal_key).toBe(1);
        const read = await transport.notes.readBody(q.row.note_id, { fresh: true });

        await expect(
          transport.notes.patchBody(q.row.note_id, {
            body: "typed after the take-back",
            opCount: read.opCount + 1,
            previousSnapshotId: read.snapshotId,
          }),
        ).rejects.toThrow(/could not be opened/);
      });

      it("a take-back that lands: the note works on key 0, and is still held from sharing", async () => {
        const q = await quarantined();
        await transport.notes.list();
        await vi.waitFor(() => expect(q.row.seal_key).toBe(0));
        await transport.folders.settings.set("team", "shared");

        // A move into a shared folder holds it private, so it never asks for a key.
        await transport.notes.updateMetadata(q.row.note_id, { path: "team/b" });
        expect(q.row).toMatchObject({ seal_key: 0, access: "private" });

        const read = await transport.notes.readBody(q.row.note_id, { fresh: true });
        await transport.notes.patchBody(q.row.note_id, {
          body: "typed",
          opCount: read.opCount + 1,
          previousSnapshotId: read.snapshotId,
        });
        expect(q.row.snapshot.seal_key).toBe(0);
      });

      it("134: the person's move into a shared folder holds it private, and the note stays healthy", async () => {
        const q = await quarantined();
        await takenBack(q);
        await transport.folders.settings.set("team", "shared");

        await transport.notes.updateMetadata(q.row.note_id, { path: "team/b" });

        expect(q.row).toMatchObject({ seal_key: 0, access: "private" });
        expect(await transport.folders.settings.list()).toContainEqual(
          expect.objectContaining({ folder_path: "team/b", access: "private", kind: "file" }),
        );
        const read = await transport.notes.readBody(q.row.note_id, { fresh: true });
        await transport.notes.patchBody(q.row.note_id, {
          body: "typed",
          opCount: read.opCount + 1,
          previousSnapshotId: read.snapshotId,
        });
        expect(q.row.snapshot.seal_key).toBe(0);
        const listed = (await transport.notes.list()).find((n) => n.note_id === q.row.note_id);
        expect(listed?.unreadable).toBeUndefined();
      });

      it("134: the rule the person sets on its folder still shares it, and saves go on", async () => {
        const q = await quarantined();
        await takenBack(q);

        await transport.folders.settings.set("work", "shared");

        expect(q.row).toMatchObject({ seal_key: 1, access: "shared" });
        const read = await transport.notes.readBody(q.row.note_id, { fresh: true });
        await transport.notes.patchBody(q.row.note_id, {
          body: "typed",
          opCount: read.opCount + 1,
          previousSnapshotId: read.snapshotId,
        });
        expect(q.row.snapshot.seal_key).toBe(1);
      });

      it("134: a folder move into shared takes it along and shares nothing", async () => {
        const q = await quarantined();
        const other = await transport.notes.createNote({ body: "mine", path: "work/c" });
        await takenBack(q);
        await transport.folders.settings.set("team", "shared");

        await transport.folders.dirs.move("work", "team/work");

        const after = await transport.notes.list();
        expect(after.find((n) => n.note_id === other.note_id)?.path).toBe("team/work/c");
        expect(server.notes.get(other.note_id)?.seal_key).toBe(0);
        expect(after.find((n) => n.note_id === q.row.note_id)?.path).toBe("team/work/b");
        expect(q.row).toMatchObject({ seal_key: 0, access: "private" });
      });

      it("134: a rule taken off that lets a parent's decide does not raise it", async () => {
        const note = await transport.notes.createNote({ body: "bad", path: "team/in/b" });
        await transport.folders.settings.set("team", "shared");
        const row = server.notes.get(note.note_id);
        if (!row) throw new Error("note missing");
        let junk = true;
        around(async (method, path, _body, send) => {
          const res = await send();
          if (!junk || method !== "GET" || !path.endsWith(`/notes/${note.note_id}`)) return res;
          return json(200, { ...(await res.json()), ciphertext: "bm90IGFuIGVudmVsb3Bl" });
        });
        await transport.folders.settings.set("team/in", "private");
        junk = false;
        expect(row.seal_key).toBe(1);
        const other = await unlocked();
        await other.notes.list();
        await vi.waitFor(() => expect(row.seal_key).toBe(0));
        other.lock();
        await transport.notes.list();

        await transport.folders.settings.set("team/in", null);

        expect(row).toMatchObject({ seal_key: 0, access: "private" });
      });

      it("134: a Restore into a shared folder holds it private", async () => {
        const q = await quarantined();
        await takenBack(q);
        await transport.notes.delete(q.row.note_id);
        await transport.folders.settings.set("work", "shared");

        await transport.notes.restore(q.row.note_id);

        expect(q.row).toMatchObject({ deleted_at: null, seal_key: 0, access: "private" });
      });

      it("134: a lock does not end it, now the device record keeps it", async () => {
        const note = await transport.notes.createNote({ body: "bad", path: "team/in/b" });
        await transport.folders.settings.set("team", "shared");
        const row = server.notes.get(note.note_id);
        if (!row) throw new Error("note missing");
        let junk = true;
        around(async (method, path, _body, send) => {
          const res = await send();
          if (!junk || method !== "GET" || !path.endsWith(`/notes/${note.note_id}`)) return res;
          return json(200, { ...(await res.json()), ciphertext: "bm90IGFuIGVudmVsb3Bl" });
        });
        await transport.folders.settings.set("team/in", "private");
        junk = false;
        const other = await unlocked();
        await other.notes.list();
        await vi.waitFor(() => expect(row.seal_key).toBe(0));
        other.lock();
        transport.lock();
        await transport.unlock(SECRET);
        await transport.notes.list();

        // The rule above would raise it, were it not still held.
        await transport.folders.settings.set("team/in", null);

        expect(row).toMatchObject({ seal_key: 0, access: "private" });
      });

      it("135: Restore with a junk head says why and sends nothing; once it opens it lands", async () => {
        const q = await quarantined();
        await transport.notes.delete(q.row.note_id);
        q.junkHead(true);
        let batches = 0;
        around(async (method, path, _body, send) => {
          if (method === "POST" && path.endsWith("/notes/batch")) batches++;
          return send();
        });

        await expect(transport.notes.restore(q.row.note_id)).rejects.toThrow(
          /could not be opened, so it stays in the trash/,
        );
        expect(batches).toBe(0);
        expect(q.row.deleted_at).not.toBeNull();

        q.junkHead(false);
        await transport.notes.restore(q.row.note_id);

        expect(q.row).toMatchObject({ deleted_at: null, access: "private", seal_key: 0 });
      });

      it("135: a folder restore brings back the others and leaves it in the trash", async () => {
        const q = await quarantined();
        const other = await transport.notes.createNote({ body: "mine", path: "work/c" });
        await transport.folders.dirs.delete("work");
        q.junkHead(true);

        await transport.folders.dirs.restore("work");

        expect(server.notes.get(other.note_id)?.deleted_at).toBeNull();
        expect(q.row.deleted_at).not.toBeNull();
      });

      it("135: Restore on key 0 with a junk head lands when its key fits its level", async () => {
        const note = await transport.notes.createNote({ body: "x", path: "work/a" });
        await transport.notes.delete(note.note_id);
        await transport.folders.settings.set("work", "shared");
        const row = server.notes.get(note.note_id);
        if (!row) throw new Error("note missing");
        row.access = "private";
        row.snapshot = { ...row.snapshot, payload: "bm90IGFuIGVudmVsb3Bl" };
        await transport.notes.list();

        await transport.notes.restore(note.note_id);

        expect(row).toMatchObject({ deleted_at: null, access: "private", seal_key: 0 });
      });

      it("135: Restore on key 0 with a junk head lands private, with no head to open", async () => {
        const note = await transport.notes.createNote({ body: "x", path: "work/a" });
        await transport.notes.delete(note.note_id);
        await transport.folders.settings.set("work", "shared");
        const row = server.notes.get(note.note_id);
        if (!row) throw new Error("note missing");
        // In the trash it keeps its level, whatever its folder does meanwhile.
        expect(row).toMatchObject({ access: "private", seal_key: 0 });
        row.snapshot = { ...row.snapshot, payload: "bm90IGFuIGVudmVsb3Bl" };

        await transport.notes.restore(note.note_id);

        expect(row).toMatchObject({ deleted_at: null, access: "private", seal_key: 0 });
      });

      it("135: Restore of a shared note on an older key with a junk head says why too", async () => {
        await transport.folders.settings.set("work", "shared");
        const note = await transport.notes.createNote({ body: "x", path: "work/a" });
        const victim = await approve(0xa7, "breq_old");
        await transport.notes.delete(note.note_id);
        await transport.bridges.revoke(victim.bridge_id);
        const row = server.notes.get(note.note_id);
        if (!row) throw new Error("note missing");
        expect(row.seal_key).toBe(1);
        row.snapshot = { ...row.snapshot, payload: "bm90IGFuIGVudmVsb3Bl" };

        await expect(transport.notes.restore(note.note_id)).rejects.toThrow(
          /could not be opened, so it stays in the trash/,
        );
        expect(row.deleted_at).not.toBeNull();
      });

      it("133: metadata that stops opening under a bridge's name, then comes back", async () => {
        const q = await quarantined();
        q.junkHead(true);
        noAccessCheck();
        const { meta } = q.row;
        Object.assign(q.row, {
          meta: "bm90IGFuIGVudmVsb3Bl",
          origin: { pairing_id: "pair_bridge" },
          level_confirmed: false,
        });
        await transport.notes.list();
        await quiet();
        Object.assign(q.row, { meta, origin: undefined, level_confirmed: true });
        await transport.notes.list();
        await quiet();

        await expect(q.save()).rejects.toThrow(/could not be opened/);
      });

      it("a re-seal that opens the head, in a batch that does not land", async () => {
        const q = await quarantined();
        failBatches();
        await transport.notes.list();
        await quiet();

        await expect(q.save()).rejects.toThrow(/could not be opened/);
        expect(q.row.snapshot.seal_key).toBe(1);
      });

      it("the person's rule change, in a batch that does not land", async () => {
        const q = await quarantined();
        q.junkHead(true);
        failBatches();
        await expect(transport.folders.settings.set("work", "shared")).rejects.toMatchObject({
          status: 500,
        });

        await expect(q.save()).rejects.toThrow(/could not be opened/);
      });

      /** The row as it was on the content key, while `during` reads it. */
      async function onKeyZeroDuring(
        q: Awaited<ReturnType<typeof quarantined>>,
        during: () => Promise<unknown>,
      ) {
        const key = await contentKey();
        const { meta, seal_key, access } = q.row;
        q.row.meta = encryptEnvelope(
          new TextEncoder().encode(
            JSON.stringify({ v: 1, path: "work/b", frontmatter: {}, structure: null }),
          ),
          key,
          adForNoteMeta(q.row.note_id),
        );
        q.row.seal_key = 0;
        q.row.access = "private";
        await during();
        q.row.meta = meta;
        q.row.seal_key = seal_key;
        q.row.access = access;
      }

      it("a rule change elsewhere, with the row listed on key 0 meanwhile", async () => {
        const q = await quarantined();
        q.junkHead(true);
        await onKeyZeroDuring(q, () => transport.folders.settings.set("other", "shared"));
        noAccessCheck();
        await transport.notes.list();

        await expect(q.save()).rejects.toThrow(/could not be opened/);
      });

      it("a folder move, with the row listed on key 0 meanwhile", async () => {
        await transport.folders.dirs.create("somewhere");
        const q = await quarantined();
        q.junkHead(true);
        await onKeyZeroDuring(q, () => transport.folders.dirs.move("somewhere", "elsewhere"));
        noAccessCheck();
        await transport.notes.list();

        await expect(q.save()).rejects.toThrow(/could not be opened/);
      });

      it("a rule change elsewhere, with the rules served as they were", async () => {
        const q = await quarantined();
        q.junkHead(true);
        const stop = q.replayRules();
        await transport.folders.settings.set("other", "shared");
        stop();
        noAccessCheck();
        await transport.notes.list();

        await expect(q.save()).rejects.toThrow(/could not be opened/);
      });

      it("a folder move that leaves the note out of its batch", async () => {
        await transport.folders.dirs.create("work");
        const q = await quarantined();
        q.junkHead(true);
        const stop = q.replayRules();
        await transport.folders.dirs.move("work", "place");
        stop();
        noAccessCheck();
        await transport.notes.list();

        await expect(q.save()).rejects.toThrow(/could not be opened/);
      });

      it("a rotation that moves it from one shared key to the next", async () => {
        const other = await approve(0x31, "breq_other");
        await approve(0x32, "breq_stays");
        const q = await quarantined();
        q.replayRules();
        await transport.bridges.revoke(other.bridge_id);
        expect(q.row.seal_key).toBe(2);

        await expect(q.save()).rejects.toThrow(/could not be opened/);
      });

      it("metadata that will not decode, then the real row", async () => {
        const key = await contentKey();
        const q = await quarantined();
        q.junkHead(true);
        noAccessCheck();
        const real = q.row.meta;
        q.row.meta = encryptEnvelope(
          new TextEncoder().encode('{"v":99}'),
          sharedKeyFor(key, 1),
          adForNoteMeta(q.row.note_id),
        );
        await transport.notes.list();
        q.row.meta = real;
        await transport.notes.list();

        await expect(q.save()).rejects.toThrow(/could not be opened/);
      });

      it("a set to private, with the row listed on key 0 meanwhile", async () => {
        const q = await quarantined();
        q.junkHead(true);
        await onKeyZeroDuring(q, () => transport.folders.settings.set("work", "private"));
        noAccessCheck();
        await transport.notes.list();

        await expect(q.save()).rejects.toThrow(/could not be opened/);
      });

      it("metadata that stops decoding while the take-back's head fetch is out", async () => {
        const key = await contentKey();
        const bad = await transport.notes.createNote({ body: "bad", path: "work/b" });
        await transport.folders.settings.set("work", "shared");
        const row = server.notes.get(bad.note_id);
        if (!row) throw new Error("note missing");
        const real = row.meta;
        let hold = true;
        let reached = false;
        let release = () => {};
        const held = new Promise<void>((r) => {
          release = r;
        });
        around(async (method, path, _body, send) => {
          if (!hold || method !== "GET" || !path.endsWith(`/notes/${bad.note_id}`)) return send();
          reached = true;
          await held;
          return json(200, {
            ...(await (await send()).json()),
            ciphertext: "bm90IGFuIGVudmVsb3Bl",
          });
        });
        const unsharing = transport.folders.settings.set("work", null);
        await vi.waitFor(() => expect(reached).toBe(true));
        noAccessCheck();
        row.meta = encryptEnvelope(
          new TextEncoder().encode('{"v":99}'),
          sharedKeyFor(key, 1),
          adForNoteMeta(bad.note_id),
        );
        await transport.notes.list();
        release();
        await unsharing;
        hold = false;
        row.meta = real;
        await transport.notes.list();
        const read = await transport.notes.readBody(bad.note_id, { fresh: true });

        await expect(
          transport.notes.patchBody(bad.note_id, {
            body: "typed after the un-share",
            opCount: read.opCount + 1,
            previousSnapshotId: read.snapshotId,
          }),
        ).rejects.toThrow(/could not be opened/);
      });

      it("one listing of the row with no metadata", async () => {
        const q = await quarantined();
        q.junkHead(true);
        noAccessCheck();
        const meta = q.row.meta;
        q.row.meta = null;
        await transport.notes.list();
        q.row.meta = meta;
        await transport.notes.list();

        await expect(q.save()).rejects.toThrow(/could not be opened/);
      });

      it("one listing of the row as it was on the content key", async () => {
        const key = await contentKey();
        const q = await quarantined();
        q.junkHead(true);
        noAccessCheck();
        const { meta, seal_key } = q.row;
        q.row.meta = encryptEnvelope(
          new TextEncoder().encode(
            JSON.stringify({ v: 1, path: "work/b", frontmatter: {}, structure: null }),
          ),
          key,
          adForNoteMeta(q.row.note_id),
        );
        q.row.seal_key = 0;
        await transport.notes.list();
        q.row.meta = meta;
        q.row.seal_key = seal_key;
        await transport.notes.list();

        await expect(q.save()).rejects.toThrow(/could not be opened/);
      });
    });

    it("metadata that did not decode, then was left out, then is whole, is healthy again", async () => {
      const key = await contentKey();
      const note = await transport.notes.createNote({ body: "x", path: "work/a" });
      await transport.folders.settings.set("work", "shared");
      const row = server.notes.get(note.note_id);
      if (!row) throw new Error("note missing");
      const real = row.meta;
      row.meta = encryptEnvelope(
        new TextEncoder().encode('{"v":99}'),
        sharedKeyFor(key, 1),
        adForNoteMeta(note.note_id),
      );
      await transport.notes.list();
      row.meta = "bm90IGFuIGVudmVsb3Bl";
      await transport.notes.list();
      row.meta = real;
      const listed = (await transport.notes.list()).find((n) => n.note_id === note.note_id);

      expect(listed?.unreadable).toBeUndefined();
    });

    it("a head that opens for a read does not lift the quarantine", async () => {
      const bad = await transport.notes.createNote({ body: "bad", path: "work/b" });
      await transport.folders.settings.set("work", "shared");
      const row = server.notes.get(bad.note_id);
      if (!row) throw new Error("note missing");
      const good = row.snapshot;
      // A server that junks the head only for the re-seal's fetch.
      let junk = true;
      around(async (method, path, _body, send) => {
        const res = await send();
        if (!junk || method !== "GET" || !path.endsWith(`/notes/${bad.note_id}`)) return res;
        return json(200, { ...(await res.json()), ciphertext: "bm90IGFuIGVudmVsb3Bl" });
      });
      await transport.folders.settings.set("work", null);
      junk = false;
      const read = await transport.notes.readBody(bad.note_id, { fresh: true });
      junk = true;

      await expect(
        transport.notes.patchBody(bad.note_id, {
          body: "typed after the un-share",
          opCount: read.opCount + 1,
          previousSnapshotId: read.snapshotId,
        }),
      ).rejects.toThrow(/could not be opened/);
      expect(row.snapshot.snapshot_id).toBe(good.snapshot_id);
    });

    it("an accept on a quarantined note says why, with no conflict dialog", async () => {
      const key = await contentKey();
      const bad = await transport.notes.createNote({ body: "bad", path: "work/b" });
      await transport.folders.settings.set("work", "shared");
      const row = server.notes.get(bad.note_id);
      if (!row) throw new Error("note missing");
      row.snapshot = { ...row.snapshot, payload: "bm90IGFuIGVudmVsb3Bl" };
      await transport.folders.settings.set("work", null);

      await expect(
        transport.proposals.accept({
          proposal: editProposal(bad.note_id, "edit", key),
          body: "edit",
        } as never),
      ).rejects.toMatchObject({
        status: 409,
        code: "invalid_input",
        message: expect.stringMatching(/Remove it instead/),
      });
      key.fill(0);
    });

    it("a note that decodes again is released", async () => {
      await undecodable("note_planted", { path: "work/x" });
      await transport.notes.list();
      await undecodable("note_planted", { path: "work/x", frontmatter: {}, structure: null });

      const listed = (await transport.notes.list()).find((n) => n.note_id === "note_planted");

      expect(listed?.unreadable).toBeUndefined();
      expect(listed?.path).toBe("work/x");
    });

    it("76: a junk head on a confirmed shared note does not block un-sharing its folder", async () => {
      const mine = await transport.notes.createNote({ body: "mine", path: "work/a" });
      const bad = await transport.notes.createNote({ body: "bad", path: "work/b" });
      await transport.folders.settings.set("work", "shared");
      const row = server.notes.get(bad.note_id);
      if (!row) throw new Error("note missing");
      row.snapshot = { ...row.snapshot, payload: "bm90IGFuIGVudmVsb3Bl" };

      await transport.folders.settings.set("work", null);

      expect(server.notes.get(mine.note_id)).toMatchObject({ access: "private", seal_key: 0 });
      expect(server.notes.get(bad.note_id)).toMatchObject({ access: "shared", seal_key: 1 });
      const listed = (await transport.notes.list()).find((n) => n.note_id === bad.note_id);
      expect(listed?.unreadable).toBe(true);
      // G3: nothing new under the shared key, and Remove is the way out.
      await expect(
        transport.notes.patchBody(bad.note_id, {
          body: "typed",
          opCount: 1,
          previousSnapshotId: row.snapshot.snapshot_id,
        }),
      ).rejects.toThrow(/could not be opened/);
      await transport.notes.delete(bad.note_id);
      expect(server.notes.get(bad.note_id)?.deleted_at).not.toBeNull();
    });

    it("105: a folder move with a quarantined note inside moves the others", async () => {
      const mine = await transport.notes.createNote({ body: "mine", path: "work/a" });
      const bad = await transport.notes.createNote({ body: "bad", path: "work/b" });
      await transport.folders.settings.set("work", "shared");
      const row = server.notes.get(bad.note_id);
      if (!row) throw new Error("note missing");
      row.snapshot = { ...row.snapshot, payload: "bm90IGFuIGVudmVsb3Bl" };
      await transport.folders.settings.set("work", null);
      const before = row.meta;

      await transport.folders.dirs.move("work", "home");

      const after = await transport.notes.list();
      expect(after.find((n) => n.note_id === mine.note_id)?.path).toBe("home/a");
      expect(row.meta).toBe(before);
      expect(after.find((n) => n.note_id === bad.note_id)?.path).toBe("work/b");
    });
  });

  it("74: an accept the rules do not vouch for says how to recover, and opening the note lands it", async () => {
    const key = await contentKey();
    const note = await transport.notes.createNote({ body: "x", path: "own/a" });
    await transport.notes.readBody(note.note_id);
    const other = await unlocked();
    await other.notes.list();
    await other.folders.settings.set("work", "shared");
    // A move alone keeps a private note private, so it is shared first.
    await other.folders.settings.set("own/a", "shared", "file");
    await other.notes.updateMetadata(note.note_id, { path: "work/a" });
    other.lock();
    server.acceptsFor(note.note_id);
    const item = { proposal: editProposal(note.note_id, "edit", key), body: "edit" } as never;

    await expect(transport.proposals.accept(item)).rejects.toMatchObject({
      status: 409,
      // Not "conflict": the review queue answers that with its changed-text dialog.
      code: "invalid_input",
      message: "This note's sharing changed in another tab or device. Open it again, then accept.",
    });

    await transport.notes.readBody(note.note_id, { fresh: true, opened: true });
    await transport.proposals.accept(item);
    expect(server.notes.get(note.note_id)?.snapshot.seal_key).toBe(1);
    key.fill(0);
  });

  describe("202: a replayed private row does not set where the note was last private", () => {
    /** Written at work/a while work/ was private, shared with work/, then moved to the
     *  private own/a, all here. The server then serves the first row (key 0, work/a)
     *  and the shared one: every ciphertext is one this device wrote. */
    async function replayed(
      editMeanwhile = false,
      rules?: { readonly replay: () => void; readonly restore: () => void },
    ): Promise<string> {
      const note = await transport.notes.createNote({ body: "draft", path: "work/a" });
      await transport.notes.list();
      const row = server.notes.get(note.note_id);
      if (!row) throw new Error("no row");
      const atWork = row.meta;
      await transport.folders.settings.set("work", "shared");
      await transport.notes.list();
      const shared = { meta: row.meta, snapshot: { ...row.snapshot } };
      await transport.notes.updateMetadata(note.note_id, { path: "own/a" });
      await transport.notes.list();
      expect(row.seal_key).toBe(0);
      Object.assign(row, { meta: atWork, seal_key: 0, access: "private" });
      rules?.replay();
      await transport.notes.list();
      // The person's own edit, sealed at the place the server is serving.
      if (editMeanwhile)
        await transport.notes.updateMetadata(note.note_id, { frontmatter: { t: "x" } });
      rules?.restore();
      Object.assign(row, { ...shared, seal_key: 1, access: "shared" });
      await transport.notes.list();
      if (rules) await transport.folders.dirs.list();
      return note.note_id;
    }

    it("new details are not sealed under the shared key", async () => {
      const id = await replayed();
      const before = server.notes.get(id)?.meta;
      await transport.notes
        .updateMetadata(id, { frontmatter: { private: "my new detail" } })
        .catch(() => undefined);
      expect(server.notes.get(id)?.meta).toBe(before);
    });

    it("an accept with what the reviewer typed is not sealed under the shared key", async () => {
      const id = await replayed();
      const key = await contentKey();
      const keys = acceptEverything();
      const item = { proposal: editProposal(id, "edit", key), body: "edit" } as never;
      await transport.proposals.accept(item, { body: "my private edit" }).catch(() => undefined);
      expect(keys.filter((k) => k > 0)).toEqual([]);
      key.fill(0);
    });

    it("nor when that edit lands while the server replays the rules too", async () => {
      // Rules from before work/ was shared, so a replay of them is possible.
      await transport.folders.settings.set("misc", "shared");
      const oldRules = structuredClone(server.docs.get("access_rules"));
      let honest = oldRules;
      const id = await replayed(true, {
        replay: () => {
          honest = structuredClone(server.docs.get("access_rules"));
          if (oldRules) server.docs.set("access_rules", oldRules);
        },
        restore: () => {
          if (honest) server.docs.set("access_rules", honest);
        },
      });
      const key = await contentKey();
      const keys = acceptEverything();
      const item = { proposal: editProposal(id, "edit", key), body: "edit" } as never;
      await transport.proposals.accept(item, { body: "my private edit" }).catch(() => undefined);
      expect(keys.filter((k) => k > 0)).toEqual([]);
      key.fill(0);
    });

    it("a note created under replayed rules does not vouch once a bridge's row names a shared key", async () => {
      await transport.folders.settings.set("misc", "shared");
      const oldRules = structuredClone(server.docs.get("access_rules"));
      await transport.folders.settings.set("work", "shared");
      const honest = structuredClone(server.docs.get("access_rules"));
      if (!oldRules || !honest) throw new Error("no rules");
      server.docs.set("access_rules", oldRules);
      await transport.notes.list();
      const made = await transport.notes.createNote({ body: "secret", path: "work/new" });
      server.docs.set("access_rules", honest);
      await transport.notes.list();
      const key = await contentKey();
      const row = server.notes.get(made.note_id);
      if (!row) throw new Error("no row");
      Object.assign(row, {
        meta: encryptEnvelope(
          encodeMeta({ path: "work/new", frontmatter: {}, structure: null }),
          sharedKeyFor(key, 1),
          adForNoteMeta(made.note_id),
        ),
        seal_key: 1,
        access: "shared",
      });
      await transport.notes.list();
      const keys = acceptEverything();
      const item = { proposal: editProposal(made.note_id, "edit", key), body: "edit" } as never;
      await transport.proposals.accept(item, { body: "my private edit" }).catch(() => undefined);
      expect(keys.filter((k) => k > 0)).toEqual([]);
      key.fill(0);
    });

    it("nor after the person edits its details while the replayed place is served", async () => {
      const id = await replayed(true);
      const key = await contentKey();
      const keys = acceptEverything();
      const item = { proposal: editProposal(id, "edit", key), body: "edit" } as never;
      await transport.proposals.accept(item, { body: "my private edit" }).catch(() => undefined);
      expect(keys.filter((k) => k > 0)).toEqual([]);
      key.fill(0);
    });
  });

  it("with the server behind this page, sharing writes refuse and private work runs", async () => {
    const mine = await transport.notes.createNote({ body: "mine", path: "home/p" });
    await transport.folders.settings.set("work", "shared");
    const first = await approve(0xa6, "breq_a");
    await approve(0xa7, "breq_b");
    await transport.bridges.revoke(first.bridge_id);
    const read = await transport.notes.readBody(mine.note_id);
    server.setSharedKeyVersion(1);
    const older = /older shared key/;

    await expect(transport.notes.createNote({ body: "n", path: "work/n" })).rejects.toThrow(older);
    await expect(transport.folders.settings.set("more", "shared")).rejects.toThrow(older);
    expect(await transport.folders.dirs.list()).toEqual([]);

    // What this used to refuse too. Only shared writes wait now.
    await transport.notes.updateMetadata(mine.note_id, { path: "home/q" });
    await transport.notes.delete(mine.note_id);
    await transport.notes.restore(mine.note_id);
    await transport.notes.patchBody(mine.note_id, {
      body: "still mine",
      opCount: read.opCount + 1,
      previousSnapshotId: read.snapshotId,
    });
    expect(server.notes.get(mine.note_id)?.snapshot.seal_key).toBe(0);
    await transport.notes.purge(mine.note_id);
    expect(server.notes.has(mine.note_id)).toBe(false);
  });

  it("174: keeping a bridge's note on a shared row while the server is behind says why, with nothing sent", async () => {
    const note = await transport.notes.createNote({ body: "x", path: "work/a" });
    await transport.folders.settings.set("work", "shared");
    const first = await approve(0xa8, "breq_a");
    await approve(0xa9, "breq_b");
    await transport.bridges.revoke(first.bridge_id);
    server.markBridgeCreated(note.note_id);
    await transport.notes.list();
    server.setSharedKeyVersion(1);
    const sent = server.calls.length;

    await expect(transport.notes.keep(note.note_id)).rejects.toThrow(/older shared key/);

    expect(
      server.calls.slice(sent).filter((c) => c.method === "POST" && c.path.endsWith("/batch")),
    ).toEqual([]);
    expect(server.notes.get(note.note_id)?.level_confirmed).toBe(false);
  });

  it("a shared key version that is not a number moves nothing, and later reads work", async () => {
    const note = await transport.notes.createNote({ body: "x", path: "work/a" });
    await transport.folders.settings.set("work", "shared");
    await transport.notes.list();
    let junk = true;
    const spy = globalThis.fetch as unknown as MockInstance<typeof fetch>;
    const inner = spy.getMockImplementation();
    if (!inner) throw new Error("fake server not installed");
    spy.mockImplementation(async (input, init) => {
      const res = await inner(input, init);
      if (!junk || !new URL(String(input)).pathname.endsWith("/account")) return res;
      return json(200, { ...(await res.json()), shared_key_version: "junk" });
    });
    await expect(transport.folders.settings.set("more", "shared")).rejects.toThrow(/older shared/);
    junk = false;

    await transport.notes.updateMetadata(note.note_id, { frontmatter: { a: "b" } });
    const other = await transport.notes.createNote({ body: "y", path: "work/b" });

    expect(server.notes.get(note.note_id)?.seal_key).toBe(1);
    expect(server.notes.get(other.note_id)?.seal_key).toBe(1);
  });

  describe("a sharing write that never gets an answer (spec 125)", () => {
    /** A request that hangs as a real one does: only an abort ends it. */
    function hang(matches: (method: string, path: string) => boolean) {
      const hung: string[] = [];
      const spy = globalThis.fetch as unknown as MockInstance<typeof fetch>;
      const inner = spy.getMockImplementation();
      if (!inner) throw new Error("fake server not installed");
      let once = true;
      spy.mockImplementation((input, init) => {
        const path = new URL(String(input)).pathname;
        if (!once || !matches(init?.method ?? "GET", path)) return inner(input, init);
        once = false;
        hung.push(path);
        return new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(new DOMException("aborted", "AbortError")),
          );
        });
      });
      return hung;
    }

    afterEach(() => {
      vi.useRealTimers();
    });

    it("fails within the bound, and the write waiting behind it lands", async () => {
      const a = await transport.notes.createNote({ body: "a", path: "a" });
      const b = await transport.notes.createNote({ body: "b", path: "b" });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const hung = hang((method, path) => method === "POST" && path.endsWith("/notes/batch"));

      const first = transport.notes.updateMetadata(a.note_id, { path: "a2" });
      const firstFailed = expect(first).rejects.toBeInstanceOf(RequestTimeoutError);
      await vi.waitFor(() => expect(hung).toHaveLength(1));
      const second = transport.notes.updateMetadata(b.note_id, { path: "b2" });
      await vi.advanceTimersByTimeAsync(LOCKED_WRITE_TIMEOUT_MS);

      await firstFailed;
      expect((await second).path).toBe("b2");
    });

    it("129: a slow answer to every head stops the write within its budget, and the next one lands", async () => {
      const heads = new Set<string>();
      for (let i = 0; i < 80; i++) {
        const n = await transport.notes.createNote({ body: `n${i}`, path: `work/n${i}` });
        heads.add(`/api/v1/notes/${n.note_id}`);
      }
      const other = await transport.notes.createNote({ body: "o", path: "own/o" });
      const webCrypto = watchWebCrypto();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      const start = Date.now();
      let asked = 0;
      // Each head inside its own deadline, so no one request fails.
      around(async (method, path, _body, send) => {
        if (method !== "GET" || !heads.has(path)) return send();
        asked += 1;
        await new Promise((r) => setTimeout(r, READ_TIMEOUT_MS - 1000));
        return send();
      });
      const first = transport.folders.settings.set("work", "shared").then(
        () => "landed",
        (e: Error) => e.message,
      );
      await vi.waitFor(() => expect(asked).toBeGreaterThan(0));
      let secondAt = 0;
      const second = transport.notes.updateMetadata(other.note_id, { path: "own/o2" });
      void second.then(
        () => {
          secondAt = Date.now();
        },
        () => undefined,
      );
      // The record's name comes from WebCrypto, on its own clock: wait for it
      // between steps, so the clock only moves while the code waits on a timer.
      // Counting event-loop turns instead failed on a busy machine (#129 took
      // 356 s against 340).
      while (secondAt === 0 && Date.now() - start < 20 * 60_000) {
        await webCrypto.settled();
        await vi.advanceTimersByTimeAsync(1000);
      }

      expect(await first).toMatch(/answering too slowly/);
      // The budget, then at most one request's deadline: not one per head.
      expect(secondAt - start).toBeLessThanOrEqual(
        SHARING_WRITE_BUDGET_MS + READ_TIMEOUT_MS + 10_000,
      );
      expect((await second).path).toBe("own/o2");
      expect(asked).toBeLessThan(80);
    });

    it("a revoke that hangs lets go, says so, and leaves the bridge pending and off the list", async () => {
      await transport.folders.settings.set("work", "shared");
      const bridge = await approve(0x11, "breq_hung");
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const hung = hang((method, path) => method === "DELETE" && path.includes("/bridges/"));

      const revoking = transport.bridges.revoke(bridge.bridge_id);
      const failed = expect(revoking).rejects.toThrow(/Disconnect it again/);
      await vi.waitFor(() => expect(hung).toHaveLength(1));
      await vi.advanceTimersByTimeAsync(LOCKED_WRITE_TIMEOUT_MS);
      await failed;

      await expect(transport.folders.settings.set("more", "shared")).rejects.toThrow(
        /Disconnect it again/,
      );
      const key = await contentKey();
      const doc = server.docs.get("bridges");
      if (!doc) throw new Error("no bridges document");
      expect(
        decodeBridges(decryptEnvelope(doc.payload, key, adForVaultDoc("bridges", doc.version)))
          .pins,
      ).toEqual([]);
    });

    it("a revoke that hangs and lands after all: nothing new goes under the key the bridge holds", async () => {
      await transport.folders.settings.set("work", "shared");
      const note = await transport.notes.createNote({ body: "x", path: "work/a" });
      const bridge = await approve(0x41, "breq_late");
      const read = await transport.notes.readBody(note.note_id);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const hung = hang((method, path) => method === "DELETE" && path.includes("/bridges/"));
      const failed = expect(transport.bridges.revoke(bridge.bridge_id)).rejects.toThrow(
        /Disconnect it again/,
      );
      await vi.waitFor(() => expect(hung).toHaveLength(1));
      await vi.advanceTimersByTimeAsync(LOCKED_WRITE_TIMEOUT_MS);
      await failed;
      vi.useRealTimers();
      const row = server.bridges.find((b) => b.bridge_id === bridge.bridge_id);
      if (!row) throw new Error("bridge missing");
      row.revoked_at = "2026-11-03T00:00:00Z";

      // The rotation it owes moves the head, so this save may conflict; what
      // matters is that nothing new is under key 1.
      await transport.notes
        .patchBody(note.note_id, {
          body: "typed after the revoke",
          opCount: read.opCount + 1,
          previousSnapshotId: read.snapshotId,
        })
        .catch(() => undefined);

      expect(server.notes.get(note.note_id)?.snapshot.seal_key).toBe(2);
      expect(row.shared_key_version).toBe(1);
    });

    it("a new note's accept that hangs keeps the note: it may land yet", async () => {
      const key = await contentKey();
      const proposal = {
        proposal_id: "prop_1",
        target_note_id: null,
        pairing_id: "pair_1",
        nonce: "",
        associated_data: "",
        status: "pending",
        created_at: "2026-10-08T00:00:00Z",
        resolved_at: null,
        resolution_reason_ciphertext: null,
        body_ciphertext: encryptEnvelope(
          new TextEncoder().encode("B"),
          key,
          adForProposal("prop_1", "pair_1"),
        ),
        path: "in/x",
      } as unknown as Proposal;
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const hung = hang((method, path) => method === "POST" && path.endsWith("/accept"));
      const failed = expect(
        transport.proposals.accept({ proposal, body: "B" } as never),
      ).rejects.toBeInstanceOf(RequestTimeoutError);
      await vi.waitFor(() => expect(hung).toHaveLength(1));
      await vi.advanceTimersByTimeAsync(LOCKED_WRITE_TIMEOUT_MS);
      await failed;

      expect(server.notes.size).toBe(1);
    });

    it.each([
      502, 503, 504,
    ])("130: a new note's accept that lands but is answered a gateway's %i keeps the note", async (status) => {
      const key = await contentKey();
      const proposal = {
        ...editProposal("", "B", key),
        target_note_id: null,
        path: "in/x",
      } as unknown as Proposal;
      let landed = false;
      around(async (method, path, _body, send) => {
        if (method !== "POST" || !path.endsWith("/prop_1/accept")) return send();
        landed = (await send()).ok;
        // A proxy's page, not the server's answer.
        return new Response("<html>Gateway Timeout</html>", { status });
      });

      await expect(
        transport.proposals.accept({ proposal, body: "B" } as never),
      ).rejects.toMatchObject({ status });

      expect(landed).toBe(true);
      expect(server.notes.size).toBe(1);
      key.fill(0);
    });

    it("a revoke that hangs and cannot restore the pin says to disconnect again, and that cures it", async () => {
      await transport.folders.settings.set("work", "shared");
      const note = await transport.notes.createNote({ body: "x", path: "work/a" });
      const bridge = await approve(0x51, "breq_nopin");
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const hung = hang((method, path) => method === "DELETE" && path.includes("/bridges/"));
      let fail = true;
      around(async (method, path, _body, send) =>
        fail && method === "POST" && path.endsWith("/notes/batch") && hung.length === 1
          ? json(500, { code: "server_error", message: "no" })
          : send(),
      );
      const failed = expect(transport.bridges.revoke(bridge.bridge_id)).rejects.toThrow(
        /Disconnect it again/,
      );
      await vi.waitFor(() => expect(hung).toHaveLength(1));
      await vi.advanceTimersByTimeAsync(LOCKED_WRITE_TIMEOUT_MS);
      await failed;
      vi.useRealTimers();
      fail = false;

      await transport.bridges.revoke(bridge.bridge_id);

      expect(server.notes.get(note.note_id)?.seal_key).toBe(2);
    });

    describe("136: later writes after a hung revoke", () => {
      async function hungDisconnect() {
        await transport.folders.settings.set("work", "shared");
        const note = await transport.notes.createNote({ body: "x", path: "work/a" });
        const bridge = await approve(0x52, "breq_lost");
        const read = await transport.notes.readBody(note.note_id);
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const hung = hang((method, path) => method === "DELETE" && path.includes("/bridges/"));
        const failed = expect(transport.bridges.revoke(bridge.bridge_id)).rejects.toThrow(
          /Disconnect it again/,
        );
        await vi.waitFor(() => expect(hung).toHaveLength(1));
        await vi.advanceTimersByTimeAsync(LOCKED_WRITE_TIMEOUT_MS);
        await failed;
        vi.useRealTimers();
        const save = () =>
          transport.notes.patchBody(note.note_id, {
            body: "typed",
            opCount: read.opCount + 1,
            previousSnapshotId: read.snapshotId,
          });
        return { bridge, note, save };
      }

      it("a shared save is refused and says to disconnect it again, and nobody is wrapped", async () => {
        const { bridge, note, save } = await hungDisconnect();

        await expect(save()).rejects.toThrow(/Disconnect it again/);

        expect(server.notes.get(note.note_id)?.seal_key).toBe(1);
        expect(server.sharedKeyVersion()).toBe(1);
        expect(
          server.bridges.find((b) => b.bridge_id === bridge.bridge_id)?.shared_key_version,
        ).toBe(1);
      });

      it("a key this page never pinned gets its message once the disconnect is settled", async () => {
        const { bridge, save } = await hungDisconnect();
        server.injectBridge(bridgeKey(0x53).b64);
        await expect(save()).rejects.toThrow(/Disconnect it again/);

        await expect(transport.bridges.revoke(bridge.bridge_id)).rejects.toThrow(/did not approve/);

        expect(server.bridges.find((b) => b.bridge_id === "pair_injected")?.wrapped).toBe("");
      });

      it("a stranger's row whose Disconnect hangs is never pinned or wrapped for", async () => {
        await transport.folders.settings.set("work", "shared");
        const note = await transport.notes.createNote({ body: "x", path: "work/a" });
        const read = await transport.notes.readBody(note.note_id);
        server.injectBridge(bridgeKey(0x55).b64);
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const hung = hang((method, path) => method === "DELETE" && path.includes("/bridges/"));
        let fail = true;
        around(async (method, path, _body, send) =>
          fail && method === "POST" && path.endsWith("/notes/batch") && hung.length === 1
            ? json(500, { code: "server_error", message: "no" })
            : send(),
        );
        const failed = expect(transport.bridges.revoke("pair_injected")).rejects.toThrow();
        await vi.waitFor(() => expect(hung).toHaveLength(1));
        await vi.advanceTimersByTimeAsync(LOCKED_WRITE_TIMEOUT_MS);
        await failed;
        vi.useRealTimers();
        fail = false;

        // Still listed, so the disconnect stays pending and nothing is sent. The
        // stranger gets no wrap.
        await expect(
          transport.notes.patchBody(note.note_id, {
            body: "typed",
            opCount: read.opCount + 1,
            previousSnapshotId: read.snapshotId,
          }),
        ).rejects.toThrow();
        expect(server.sharedKeyVersion()).toBe(1);
        expect(server.bridges.find((b) => b.bridge_id === "pair_injected")?.wrapped).toBe("");
        const doc = server.docs.get("bridges");
        const key = await contentKey();
        const keys = doc
          ? decodeBridges(
              decryptEnvelope(doc.payload, key, adForVaultDoc("bridges", doc.version)),
            ).pins.map((p) => p.key)
          : [];
        expect(keys).not.toContain(bridgeKey(0x55).b64);
      });

      it("disconnecting again cures it", async () => {
        const { bridge, note } = await hungDisconnect();

        await transport.bridges.revoke(bridge.bridge_id);

        expect(server.notes.get(note.note_id)?.seal_key).toBe(2);
        const read = await transport.notes.readBody(note.note_id, { fresh: true });
        await transport.notes.patchBody(note.note_id, {
          body: "typed",
          opCount: read.opCount + 1,
          previousSnapshotId: read.snapshotId,
        });
        expect(server.notes.get(note.note_id)?.snapshot.seal_key).toBe(2);
      });

      it("a second try that hangs too stays pending, and the key still gets no wrap", async () => {
        const { bridge, note } = await hungDisconnect();
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const hung = hang((method, path) => method === "DELETE" && path.includes("/bridges/"));
        const failed = expect(transport.bridges.revoke(bridge.bridge_id)).rejects.toThrow(
          /Disconnect it again/,
        );
        await vi.waitFor(() => expect(hung).toHaveLength(1));
        await vi.advanceTimersByTimeAsync(LOCKED_WRITE_TIMEOUT_MS);
        await failed;
        vi.useRealTimers();

        await expect(transport.notes.createNote({ body: "y", path: "work/b" })).rejects.toThrow(
          /Disconnect it again/,
        );

        expect(server.notes.get(note.note_id)?.seal_key).toBe(1);
        expect(
          server.bridges.find((b) => b.bridge_id === bridge.bridge_id)?.shared_key_version,
        ).toBe(1);
      });
    });

    describe("138: a failed Disconnect puts no key on the list", () => {
      async function failedDisconnect(bridgeId: string) {
        around(async (method, path, _body, send) =>
          method === "DELETE" && path.includes("/bridges/")
            ? json(500, { code: "server_error", message: "no" })
            : send(),
        );
        await expect(transport.bridges.revoke(bridgeId)).rejects.toThrow();
      }

      async function pinned(): Promise<ReadonlyArray<string>> {
        const doc = server.docs.get("bridges");
        if (!doc) return [];
        const key = await contentKey();
        return decodeBridges(
          decryptEnvelope(doc.payload, key, adForVaultDoc("bridges", doc.version)),
        ).pins.map((p) => p.key);
      }

      it("a stranger's row is not pinned, and nothing is wrapped for it", async () => {
        await transport.folders.settings.set("work", "shared");
        const stranger = bridgeKey(0x56).b64;
        server.injectBridge(stranger);

        await failedDisconnect("pair_injected");

        expect(await pinned()).not.toContain(stranger);
        await expect(transport.notes.createNote({ body: "y", path: "work/b" })).rejects.toThrow(
          /Disconnect it again/,
        );
        expect(server.bridges.find((b) => b.bridge_id === "pair_injected")?.wrapped).toBe("");
      });

      it("a real bridge's row with its key swapped is not pinned under the swapped key", async () => {
        await transport.folders.settings.set("work", "shared");
        const bridge = await approve(0x57, "breq_swapped");
        const swapped = bridgeKey(0x58).b64;
        const row = server.bridges.find((b) => b.bridge_id === bridge.bridge_id);
        if (!row) throw new Error("no bridge row");
        const wrappedBefore = row.wrapped;
        row.public_key = swapped;

        await failedDisconnect(bridge.bridge_id);

        expect(await pinned()).not.toContain(swapped);
        await transport.notes.createNote({ body: "y", path: "work/b" }).catch(() => undefined);
        expect(row.wrapped).toBe(wrappedBefore);
      });
    });

    it("a read that fails does not leave its other half to land during the next write", async () => {
      const note = await transport.notes.createNote({ body: "x", path: "mine" });
      await transport.notes.list();
      let step = 0;
      let release = () => {};
      const held = new Promise<void>((r) => {
        release = r;
      });
      around(async (method, path, _body, send) => {
        if (step === 0 && method === "POST" && path.endsWith("/notes/batch")) {
          step = 1;
          return json(409, { code: "conflict", message: "changed" });
        }
        if (step === 1 && method === "GET" && path.endsWith("/account/notes")) {
          return json(500, { code: "server_error", message: "no" });
        }
        if (step === 1 && method === "GET" && path.endsWith("/vault-docs")) await held;
        return send();
      });
      let settled = false;
      const trash = transport.notes
        .delete(note.note_id)
        .catch(() => undefined)
        .finally(() => {
          settled = true;
        });
      await vi.waitFor(() => expect(step).toBe(1));
      for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 2));

      expect(settled).toBe(false);
      release();
      await trash;
    });

    describe("a new note's accept with no answer, tried again", () => {
      async function newNoteItem() {
        const key = await contentKey();
        const proposal = {
          proposal_id: "prop_again",
          target_note_id: null,
          pairing_id: "pair_1",
          nonce: "",
          associated_data: "",
          status: "pending",
          created_at: "2026-10-08T00:00:00Z",
          resolved_at: null,
          resolution_reason_ciphertext: null,
          body_ciphertext: encryptEnvelope(
            new TextEncoder().encode("B"),
            key,
            adForProposal("prop_again", "pair_1"),
          ),
          path: "in/x",
        } as unknown as Proposal;
        return { proposal, body: "B" } as never;
      }

      async function hungAcceptOf(item: never, opts?: never, during: () => void = () => {}) {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const hung = hang((method, path) => method === "POST" && path.endsWith("/accept"));
        const failed = expect(transport.proposals.accept(item, opts)).rejects.toBeInstanceOf(
          RequestTimeoutError,
        );
        await vi.waitFor(() => expect(hung).toHaveLength(1));
        during();
        await vi.advanceTimersByTimeAsync(LOCKED_WRITE_TIMEOUT_MS);
        await failed;
        vi.useRealTimers();
      }

      async function hungAccept(during: () => void = () => {}) {
        const item = await newNoteItem();
        await hungAcceptOf(item, undefined, during);
        return item;
      }

      const acceptsAnswered = (...statuses: number[]) =>
        around(async (method, path, _body, send) => {
          if (method !== "POST" || !path.endsWith("/accept")) return send();
          const status = statuses.shift() ?? 200;
          return json(status, status === 200 ? {} : { code: "server_error", message: "no" });
        });

      /** As the real server answers, unless two accepts race (409). */
      const notPending = (status = 400) =>
        around(async (method, path, _body, send) =>
          method === "POST" && path.endsWith("/accept")
            ? json(status, {
                code: status === 400 ? "invalid_input" : "conflict",
                message: "proposal is not pending",
              })
            : send(),
        );

      /** What this write sends besides the accept. */
      function writes() {
        const sent: string[] = [];
        around(async (method, path, _body, send) => {
          if (method !== "GET") sent.push(`${method} ${path.replace(/^.*\/api\/v1/, "")}`);
          return send();
        });
        return sent;
      }

      const sentWrites = (sent: string[]) => sent.filter((w) => !w.endsWith("/accept"));

      /** The person's own edit of the note, between tries. */
      async function save(id: string, body: string) {
        const read = await transport.notes.readBody(id, { fresh: true });
        await transport.notes.patchBody(id, {
          body,
          opCount: read.opCount + 1,
          previousSnapshotId: read.snapshotId,
        });
      }

      /** A note kept from an accept with no answer, in a shared folder, now
       *  quarantined: its head would not open when it was un-shared. */
      async function quarantinedKept() {
        await transport.folders.settings.set("in", "shared");
        const item = await hungAccept();
        const kept = theOnlyNote();
        let junk = true;
        around(async (method, path, _body, send) => {
          const res = await send();
          if (!junk || method !== "GET" || !path.endsWith(`/notes/${kept}`)) return res;
          return json(200, { ...(await res.json()), ciphertext: "bm90IGFuIGVudmVsb3Bl" });
        });
        await transport.folders.settings.set("in", null);
        junk = false;
        expect(server.notes.get(kept)?.seal_key).toBe(1);
        return { item, kept };
      }

      const bodyOf = async (id: string) =>
        (await transport.notes.readBody(id, { fresh: true })).body;

      function theOnlyNote(): string {
        const ids = [...server.notes.keys()];
        expect(ids).toHaveLength(1);
        return ids[0] as string;
      }

      it("uses the note it kept, rather than making a second", async () => {
        const item = await hungAccept();
        const kept = theOnlyNote();
        acceptsAnswered(200);

        const id = await transport.proposals.accept(item);

        expect(theOnlyNote()).toBe(kept);
        expect(id).toBe(kept);
        expect(await bodyOf(id)).toBe("B");
      });

      it("a discard that lands takes away the note an earlier try made", async () => {
        await transport.folders.settings.set("in", "shared");
        await hungAccept();
        theOnlyNote();

        await transport.proposals.dismiss("prop_again");

        expect([...server.notes.keys()]).toHaveLength(0);
      });

      it("a reject that lands takes it away too", async () => {
        await hungAccept();
        theOnlyNote();

        await transport.proposals.reject("prop_again", {});

        expect([...server.notes.keys()]).toHaveLength(0);
      });

      it("a discard keeps the note once the person has typed in it", async () => {
        await hungAccept();
        const kept = theOnlyNote();
        await save(kept, "mine now");

        await transport.proposals.dismiss("prop_again");

        expect(theOnlyNote()).toBe(kept);
        expect(await bodyOf(kept)).toBe("mine now");
      });

      it("a discard keeps the note once the person has moved it", async () => {
        await hungAccept();
        const kept = theOnlyNote();
        await transport.notes.updateMetadata(kept, { path: "elsewhere/x" });

        const left = await transport.proposals.dismiss("prop_again");

        expect(theOnlyNote()).toBe(kept);
        expect(left).toEqual({ noteId: kept, path: "elsewhere/x" });
      });

      it("245: a discard keeps the note while it is open, and the typing in it saves", async () => {
        await hungAccept();
        const kept = theOnlyNote();
        const opened = await transport.notes.readBody(kept, { opened: true });

        const left = await transport.proposals.dismiss("prop_again");

        expect(theOnlyNote()).toBe(kept);
        expect(left).toEqual({ noteId: kept, path: "in/x" });
        await transport.notes.patchBody(kept, {
          body: "typed before the save landed",
          opCount: opened.opCount + 1,
          previousSnapshotId: opened.snapshotId,
        });
        expect(await bodyOf(kept)).toBe("typed before the save landed");
      });

      it("244: after a lock a discard leaves the note and names it", async () => {
        await hungAccept();
        const kept = theOnlyNote();
        transport.lock();
        await transport.unlock(SECRET);

        const left = await transport.proposals.dismiss("prop_again");

        expect(theOnlyNote()).toBe(kept);
        expect(left).toEqual({ noteId: kept, path: "in/x" });
      });

      it("a discard with no note behind it names none", async () => {
        await newNoteItem();

        expect(await transport.proposals.dismiss("prop_again")).toBeNull();
      });

      /** The note listings this page asks for from here on. */
      function listings() {
        const sent: string[] = [];
        around(async (method, path, _body, send) => {
          if (method === "GET" && path.endsWith("/account/notes")) sent.push(path);
          return send();
        });
        return sent;
      }

      it("a discard with no note behind it reads no listing of every note", async () => {
        await newNoteItem();
        await transport.notes.list();
        const sent = listings();

        expect(await transport.proposals.dismiss("prop_again")).toBeNull();

        expect(sent).toEqual([]);
      });

      it("a reject with no note behind it reads no listing of every note", async () => {
        await newNoteItem();
        await transport.notes.list();
        const sent = listings();

        await transport.proposals.reject("prop_again", {});

        expect(sent).toEqual([]);
      });

      it("a discard of an open note it made names it without a listing of every note", async () => {
        await hungAccept();
        const kept = theOnlyNote();
        await transport.notes.readBody(kept, { opened: true });
        const sent = listings();

        expect(await transport.proposals.dismiss("prop_again")).toEqual({
          noteId: kept,
          path: "in/x",
        });
        expect(sent).toEqual([]);
      });

      it("a discard that takes the note away names none", async () => {
        await hungAccept();

        expect(await transport.proposals.dismiss("prop_again")).toBeNull();
      });

      it("a discard the server refuses leaves the note", async () => {
        await hungAccept();
        const kept = theOnlyNote();
        around(async (method, path, _body, send) =>
          method === "DELETE" && path.endsWith("/proposals/prop_again")
            ? json(400, { code: "invalid_input", message: "proposal is not pending" })
            : send(),
        );

        await expect(transport.proposals.dismiss("prop_again")).rejects.toThrow();

        expect(theOnlyNote()).toBe(kept);
      });

      it("makes the note again if the kept one was purged", async () => {
        const item = await hungAccept();
        await transport.notes.purge(theOnlyNote());
        acceptsAnswered(200);

        const id = await transport.proposals.accept(item);

        expect(theOnlyNote()).toBe(id);
        expect(await bodyOf(id)).toBe("B");
      });

      it("brings the kept one back if it is in the trash, rather than making a second", async () => {
        const item = await hungAccept();
        const kept = theOnlyNote();
        await transport.notes.delete(kept);
        acceptsAnswered(200);

        expect(await transport.proposals.accept(item)).toBe(kept);

        expect(server.notes.get(kept)?.deleted_at).toBeNull();
      });

      it("puts what the reviewer changed on the kept note", async () => {
        const item = await hungAccept();
        const kept = theOnlyNote();
        acceptsAnswered(200);

        const id = await transport.proposals.accept(item, {
          path: "reviewed/elsewhere",
          body: "the reviewer's text",
          frontmatter: { tag: "x" },
        } as never);

        expect(id).toBe(kept);
        expect(theOnlyNote()).toBe(kept);
        const listed = (await transport.notes.list()).find((n) => n.note_id === id);
        expect(listed).toMatchObject({ path: "reviewed/elsewhere", frontmatter: { tag: "x" } });
        expect(await bodyOf(id)).toBe("the reviewer's text");
      });

      it("a retry moved to a private folder takes the first copy away from agents", async () => {
        await transport.folders.settings.set("in", "shared");
        const item = await hungAccept();
        const kept = theOnlyNote();
        expect(server.notes.get(kept)?.seal_key).toBe(1);
        acceptsAnswered(200);

        await transport.proposals.accept(item, { path: "private/x" } as never);

        expect(theOnlyNote()).toBe(kept);
        expect(server.notes.get(kept)).toMatchObject({ access: "private", seal_key: 0 });
        expect(server.notes.get(kept)?.snapshot.seal_key).toBe(0);
      });

      it("says so when the first had landed and the changes were not applied", async () => {
        const item = await hungAccept();
        const kept = theOnlyNote();
        notPending();

        await expect(
          transport.proposals.accept(item, { body: "changed" } as never),
        ).rejects.toThrow(/changes made here were not applied/);

        expect(theOnlyNote()).toBe(kept);
        expect(await bodyOf(kept)).toBe("B");
      });

      it("the first landed and the server races: says the same", async () => {
        const item = await hungAccept();
        notPending(409);

        await expect(
          transport.proposals.accept(item, { body: "changed" } as never),
        ).rejects.toThrow(/changes made here were not applied/);
      });

      it("the first landed and recorded the agent on the note, its answer lost: says it was settled", async () => {
        const item = await newNoteItem();
        // The accept lands, and records the agent as the note's origin, but a
        // proxy's page comes back in place of the server's answer.
        let lost = true;
        around(async (method, path, _body, send) => {
          if (!lost || method !== "POST" || !path.endsWith("/prop_again/accept")) return send();
          lost = false;
          await send();
          return new Response("<html>Bad Gateway</html>", { status: 502 });
        });
        await expect(transport.proposals.accept(item)).rejects.toMatchObject({ status: 502 });
        const kept = theOnlyNote();
        expect(server.notes.get(kept)?.origin).toEqual({ pairing_id: "pair_1" });
        server.resolved.push({ proposal_id: "prop_again", status: "accepted" });
        const sent = writes();

        await expect(
          transport.proposals.accept(item, { body: "changed" } as never),
        ).rejects.toThrow(/already settled/);

        expect(sentWrites(sent)).toEqual([]);
        expect(theOnlyNote()).toBe(kept);
        expect(await bodyOf(kept)).toBe("B");
      });

      it("a pending card does not move a note the person made private, or seal its text for agents", async () => {
        await transport.folders.settings.set("in", "shared");
        const item = await hungAccept();
        const kept = theOnlyNote();
        await transport.notes.updateMetadata(kept, { path: "priv/x" });
        expect(server.notes.get(kept)?.seal_key).toBe(0);
        await save(kept, "my private diary");
        acceptsAnswered(200);
        const sent = writes();

        await expect(transport.proposals.accept(item)).rejects.toThrow(/stays as it is/);

        expect(sentWrites(sent)).toEqual([]);
        expect(server.notes.get(kept)).toMatchObject({ access: "private", seal_key: 0 });
        expect(await bodyOf(kept)).toBe("my private diary");
        const listed = (await transport.notes.list()).find((n) => n.note_id === kept);
        expect(listed?.path).toBe("priv/x");
      });

      it("a pending card does not write over an edit made in place", async () => {
        const item = await hungAccept();
        const kept = theOnlyNote();
        await save(kept, "typed since");
        acceptsAnswered(200);

        await expect(
          transport.proposals.accept(item, { body: "the card's" } as never),
        ).rejects.toThrow(/stays as it is/);

        expect(await bodyOf(kept)).toBe("typed since");
      });

      /** An edit proposal accepted on the note, as the real server stores it. */
      async function acceptedEdit(noteId: string, body: string) {
        const key = await contentKey();
        const proposal = {
          proposal_id: "prop_edit",
          target_note_id: noteId,
          pairing_id: "pair_1",
          nonce: "",
          associated_data: "",
          status: "pending",
          created_at: "2026-10-08T00:00:00Z",
          resolved_at: null,
          resolution_reason_ciphertext: null,
          body_ciphertext: encryptEnvelope(
            new TextEncoder().encode(body),
            key,
            adForProposal("prop_edit", "pair_1"),
          ),
        } as unknown as Proposal;
        server.acceptsFor(noteId);
        await transport.proposals.accept({ proposal, body } as never);
      }

      it("R6: an accepted edit writes its head with op count 0 and leaves the metadata alone", async () => {
        const item = await hungAccept();
        const kept = theOnlyNote();

        await acceptedEdit(kept, "the accepted edit");

        expect(item).toBeDefined();
        expect(server.notes.get(kept)?.snapshot.op_count).toBe(0);
        expect(server.notes.get(kept)?.meta_version).toBe(1);
      });

      it("T10: a retry of the first card does not write over an edit accepted on the note", async () => {
        const item = await hungAccept();
        const kept = theOnlyNote();
        await acceptedEdit(kept, "the accepted edit");
        acceptsAnswered(200);

        await expect(transport.proposals.accept(item)).rejects.toThrow(/stays as it is/);

        expect(await bodyOf(kept)).toBe("the accepted edit");
      });

      it("the same, with what the reviewer changed on the card", async () => {
        const item = await hungAccept();
        const kept = theOnlyNote();
        await acceptedEdit(kept, "the accepted edit");
        acceptsAnswered(200);
        const sent = writes();

        await expect(
          transport.proposals.accept(item, { path: "in/elsewhere" } as never),
        ).rejects.toThrow(/stays as it is/);

        expect(sentWrites(sent)).toEqual([]);
        expect(await bodyOf(kept)).toBe("the accepted edit");
      });

      /** Another device's edit landing now, under the content key. */
      async function landEdit(noteId: string, text: string) {
        const n = server.notes.get(noteId);
        if (!n) throw new Error("no note");
        n.snapshot = {
          snapshot_id: "snap_edit",
          payload: encryptEnvelope(
            new TextEncoder().encode(text),
            await contentKey(),
            adForSnapshot(noteId, "snap_edit"),
          ),
          op_count: 0,
          seal_key: n.seal_key,
        };
      }

      it("an edit landing between the retry's two reads of the head is not written over", async () => {
        const item = await hungAccept();
        const kept = theOnlyNote();
        acceptsAnswered(200);
        let reads = 0;
        around(async (method, path, _body, send) => {
          if (method === "GET" && path.endsWith(`/notes/${kept}`) && ++reads === 2) {
            await landEdit(kept, "the edit");
          }
          return send();
        });

        await expect(
          transport.proposals.accept(item, { body: "card text" } as never),
        ).rejects.toThrow(/stays as it is/);

        expect(await bodyOf(kept)).toBe("the edit");
      });

      it("an edit landing just before the retry's write is refused by the server, not written over", async () => {
        const item = await hungAccept();
        const kept = theOnlyNote();
        acceptsAnswered(200);
        around(async (method, path, _body, send) => {
          if (method === "PATCH" && path.endsWith(`/notes/${kept}`)) {
            await landEdit(kept, "the edit");
          }
          return send();
        });

        await expect(
          transport.proposals.accept(item, { body: "card text" } as never),
        ).rejects.toThrow();

        expect(await bodyOf(kept)).toBe("the edit");
      });

      it("a create with no answer that lands during the next try: either head counts as this page's", async () => {
        const item = await newNoteItem();
        acceptsAnswered(200);
        let first: (() => Promise<Response>) | null = null;
        around(async (method, path, _body, send) => {
          if (method !== "POST" || !path.endsWith("/notes")) return send();
          if (!first) {
            first = send;
            throw new TypeError("Failed to fetch");
          }
          await first();
          return send();
        });
        await expect(transport.proposals.accept(item)).rejects.toThrow();

        await transport.proposals.accept(item, { body: "card text" } as never);

        expect(await bodyOf(theOnlyNote())).toBe("card text");
      });

      it("after a lock a retry with changes leaves the note and says so: only the try's page knows its head", async () => {
        const item = await hungAccept();
        const kept = theOnlyNote();
        transport.lock();
        await transport.unlock(SECRET);
        await transport.notes.list();
        acceptsAnswered(200);

        await expect(
          transport.proposals.accept(item, { body: "card text" } as never),
        ).rejects.toThrow(/stays as it is/);

        expect(await bodyOf(kept)).toBe("B");
      });

      it("a retry that moved the note and then found its text changed says what it did", async () => {
        const item = await hungAccept();
        const kept = theOnlyNote();
        acceptsAnswered(200);
        let reads = 0;
        around(async (method, path, _body, send) => {
          if (method === "GET" && path.endsWith(`/notes/${kept}`) && ++reads === 2) {
            await landEdit(kept, "the edit");
          }
          return send();
        });

        await expect(
          transport.proposals.accept(item, { path: "in/moved", body: "card text" } as never),
        ).rejects.toThrow(/moved where you asked/);

        expect(await bodyOf(kept)).toBe("the edit");
        const listed = (await transport.notes.list()).find((n) => n.note_id === kept);
        expect(listed?.path).toBe("in/moved");
      });

      it("162: a save landing after the retry's head check is not re-sealed by its move", async () => {
        await transport.folders.settings.set("work", "shared");
        const item = await hungAccept();
        const kept = theOnlyNote();
        acceptsAnswered(200);
        let reads = 0;
        around(async (method, path, _body, send) => {
          if (method !== "GET" || !path.endsWith(`/notes/${kept}`)) return send();
          const res = await send();
          if (++reads === 1) await landEdit(kept, "my private typing");
          return res;
        });

        await expect(
          transport.proposals.accept(item, { path: "work/moved" } as never),
        ).rejects.toThrow(/stays as it is/);

        expect(server.notes.get(kept)).toMatchObject({ access: "private", seal_key: 0 });
        expect(server.notes.get(kept)?.snapshot.seal_key).toBe(0);
        expect(await bodyOf(kept)).toBe("my private typing");
      });

      it("a re-seal between the retry's two reads moves the head and not the text: it lands", async () => {
        const item = await hungAccept();
        const kept = theOnlyNote();
        acceptsAnswered(200);
        let reads = 0;
        around(async (method, path, _body, send) => {
          if (method === "GET" && path.endsWith(`/notes/${kept}`) && ++reads === 2) {
            await landEdit(kept, "B");
          }
          return send();
        });

        await transport.proposals.accept(item, { body: "card text" } as never);

        expect(await bodyOf(kept)).toBe("card text");
      });

      it("a rename since the first try keeps the note as it is, though its head has not moved", async () => {
        const item = await hungAccept();
        const kept = theOnlyNote();
        await transport.notes.updateMetadata(kept, { path: "in/theirs" });
        acceptsAnswered(200);

        await expect(
          transport.proposals.accept(item, { body: "card text" } as never),
        ).rejects.toThrow(/stays as it is/);

        expect(await bodyOf(kept)).toBe("B");
        const listed = (await transport.notes.list()).find((n) => n.note_id === kept);
        expect(listed?.path).toBe("in/theirs");
      });

      it("a head that will not open is not written over", async () => {
        const item = await hungAccept();
        const kept = theOnlyNote();
        acceptsAnswered(200);
        around(async (method, path, _body, send) => {
          const res = await send();
          if (method !== "GET" || !path.endsWith(`/notes/${kept}`)) return res;
          return json(200, { ...(await res.json()), ciphertext: "bm90IGFuIGVudmVsb3Bl" });
        });
        const sent = writes();

        await expect(
          transport.proposals.accept(item, { body: "the card's" } as never),
        ).rejects.toThrow(/stays as it is/);

        expect(sentWrites(sent)).toEqual([]);
      });

      it("a frontmatter change alone reaches an untouched note", async () => {
        const item = await hungAccept();
        const kept = theOnlyNote();
        acceptsAnswered(200);

        await transport.proposals.accept(item, { frontmatter: { only: "this" } } as never);

        const listed = (await transport.notes.list()).find((n) => n.note_id === kept);
        expect(listed).toMatchObject({ path: "in/x", frontmatter: { only: "this" } });
      });

      it("a move of an untouched note keeps what else its metadata holds", async () => {
        const item = await hungAccept();
        const kept = theOnlyNote();
        const row = server.notes.get(kept);
        if (!row) throw new Error("note missing");
        const key = await contentKey();
        row.meta = encryptEnvelope(
          new TextEncoder().encode(
            JSON.stringify({ v: 1, path: "in/x", frontmatter: {}, structure: { sections: [] } }),
          ),
          key,
          adForNoteMeta(kept),
        );
        key.fill(0);
        acceptsAnswered(200);

        await transport.proposals.accept(item, { path: "moved/x" } as never);

        const listed = (await transport.notes.list()).find((n) => n.note_id === kept);
        expect(listed).toMatchObject({ path: "moved/x", structure: { sections: [] } });
      });

      it("says the accept landed when the changes then fail", async () => {
        const item = await hungAccept();
        acceptsAnswered(200);
        around(async (method, path, _body, send) =>
          method === "PATCH" && path.includes("/notes/")
            ? json(500, { code: "server_error", message: "no" })
            : send(),
        );

        await expect(
          transport.proposals.accept(item, { body: "changed" } as never),
        ).rejects.toThrow(/Accepted, but your changes could not be saved/);
      });

      it("a note a bridge filed under the id is not taken for the kept one", async () => {
        await transport.folders.settings.set("in", "shared");
        const item = await hungAccept();
        const kept = theOnlyNote();
        await transport.notes.purge(kept);
        await transport.folders.settings.set("in", null);
        const key = await contentKey();
        const shared = sharedKeyFor(key, 1);
        server.notes.set(kept, {
          note_id: kept,
          meta: encryptEnvelope(
            new TextEncoder().encode(
              JSON.stringify({ v: 1, path: "in/x", frontmatter: {}, structure: null }),
            ),
            shared,
            adForNoteMeta(kept),
          ),
          meta_version: 1,
          access: "trusted",
          seal_key: 1,
          deleted_at: null,
          updated_at: "2026-11-03T00:00:00Z",
          snapshot: { snapshot_id: "s_1", payload: "", op_count: 0, seal_key: 1 },
          origin: { pairing_id: "pair_bridge" },
          level_confirmed: false,
        });
        key.fill(0);
        const sent = writes();

        await expect(
          transport.proposals.accept(item, { body: "the reviewer's rewrite" } as never),
        ).rejects.toThrow(/was not made here/);

        expect(sent).toEqual([]);
      });

      it("a quarantined kept note is refused before the accept, with nothing sent", async () => {
        const { item } = await quarantinedKept();
        const sent = writes();

        await expect(
          transport.proposals.accept(item, { body: "new text" } as never),
        ).rejects.toThrow(/could not be opened/);

        expect(sent).toEqual([]);
      });

      it("a quarantined id is not made again under a shared key when its row goes missing", async () => {
        const { item, kept } = await quarantinedKept();
        server.notes.delete(kept);
        const sent = writes();

        await expect(transport.proposals.accept(item)).rejects.toThrow(
          /could not be opened on this device earlier/,
        );

        expect(sent).toEqual([]);
      });

      it("a create refused for its id, with the row then listed, uses that note", async () => {
        const item = await hungAccept();
        const kept = theOnlyNote();
        let hide = true;
        around(async (method, path, _body, send) => {
          const res = await send();
          if (method === "POST" && path.endsWith("/notes")) hide = false;
          if (!hide || method !== "GET" || !path.endsWith("/account/notes")) return res;
          const rows = (await res.json()) as Array<{ note_id: string }>;
          return json(
            200,
            rows.filter((r) => r.note_id !== kept),
          );
        });
        acceptsAnswered(200);

        expect(await transport.proposals.accept(item)).toBe(kept);
        expect(theOnlyNote()).toBe(kept);
      });

      it("a create refused for moved rules keeps that message", async () => {
        const item = await newNoteItem();
        around(async (method, path, _body, send) =>
          method === "POST" && path.endsWith("/notes")
            ? json(409, {
                code: "conflict",
                message: "the rules moved",
                details: { docs: ["access_rules"] },
              })
            : send(),
        );

        await expect(transport.proposals.accept(item)).rejects.toThrow(/the rules moved/);
      });

      describe("this try's note, when the accept says the proposal is settled", () => {
        const settledAs = (status: string | null) =>
          around(async (method, path, _body, send) => {
            if (method === "POST" && path.endsWith("/accept")) {
              return json(400, { code: "invalid_input", message: "proposal is not pending" });
            }
            if (method === "GET" && path.endsWith("/account/proposals")) {
              return status === null
                ? json(500, { code: "server_error", message: "no" })
                : json(200, [{ proposal_id: "prop_again", status }]);
            }
            return send();
          });

        it("stays if another device's accept landed: it may be using this note", async () => {
          settledAs("accepted");
          await expect(transport.proposals.accept(await newNoteItem())).rejects.toThrow();
          expect(server.notes.size).toBe(1);
        });

        it("stays if the answer cannot be read: a stray is better than a loss", async () => {
          settledAs(null);
          await expect(transport.proposals.accept(await newNoteItem())).rejects.toThrow();
          expect(server.notes.size).toBe(1);
        });

        it("goes if it was rejected: nobody asked for this text", async () => {
          settledAs("rejected");
          await expect(transport.proposals.accept(await newNoteItem())).rejects.toThrow();
          expect(server.notes.size).toBe(0);
        });
      });

      it("a stale card does not write over a note the person has edited since", async () => {
        const item = await newNoteItem();
        acceptsAnswered(200);
        const id = await transport.proposals.accept(item);
        const read = await transport.notes.readBody(id, { fresh: true });
        await transport.notes.patchBody(id, {
          body: "the person's own edit",
          opCount: read.opCount + 1,
          previousSnapshotId: read.snapshotId,
        });
        await transport.notes.updateMetadata(id, { path: "moved/by/them" });
        notPending();

        await expect(transport.proposals.accept(item)).rejects.toThrow(/not applied/);

        expect(await bodyOf(id)).toBe("the person's own edit");
        const listed = (await transport.notes.list()).find((n) => n.note_id === id);
        expect(listed?.path).toBe("moved/by/them");
      });

      it("no answer twice, with a change in between, is still one note", async () => {
        const item = await hungAccept();
        await hungAcceptOf(item, { body: "changed" } as never);
        acceptsAnswered(200);

        const id = await transport.proposals.accept(item);

        expect(theOnlyNote()).toBe(id);
      });

      it("a retry answered with an error keeps the same note for the next", async () => {
        const item = await hungAccept();
        acceptsAnswered(500, 200);

        await expect(transport.proposals.accept(item)).rejects.toMatchObject({ status: 500 });
        await transport.proposals.accept(item);

        expect(server.notes.size).toBe(1);
      });

      it("another tab's retry uses the same note", async () => {
        const item = await hungAccept();
        const kept = theOnlyNote();
        acceptsAnswered(200);
        const other = await unlocked();

        const id = await other.proposals.accept(item);
        other.lock();

        expect(id).toBe(kept);
        expect(theOnlyNote()).toBe(kept);
      });

      it("a retry after a lock uses the same note", async () => {
        const item = await hungAccept(() => transport.lock());
        const kept = theOnlyNote();
        await transport.unlock(SECRET);
        acceptsAnswered(200);

        expect(await transport.proposals.accept(item)).toBe(kept);
        expect(theOnlyNote()).toBe(kept);
      });

      it("a create whose answer was lost is not made twice", async () => {
        const item = await newNoteItem();
        let lost = true;
        around(async (method, path, _body, send) => {
          const res = await send();
          if (lost && method === "POST" && path.endsWith("/notes")) {
            lost = false;
            throw new TypeError("Failed to fetch");
          }
          return res;
        });
        acceptsAnswered(200);
        await expect(transport.proposals.accept(item)).rejects.toBeDefined();
        const kept = theOnlyNote();

        expect(await transport.proposals.accept(item)).toBe(kept);
        expect(theOnlyNote()).toBe(kept);
      });

      it("a listing that hides the kept note gets a refusal, not a second note", async () => {
        const item = await hungAccept();
        const kept = theOnlyNote();
        around(async (method, path, _body, send) => {
          const res = await send();
          if (method !== "GET" || !path.endsWith("/account/notes")) return res;
          const rows = (await res.json()) as Array<{ note_id: string }>;
          return json(
            200,
            rows.filter((r) => r.note_id !== kept),
          );
        });

        await expect(transport.proposals.accept(item)).rejects.toThrow(/could not be read/);

        expect(theOnlyNote()).toBe(kept);
      });

      it("keeps the note if the retry is refused: the first may have landed", async () => {
        const item = await hungAccept();
        notPending();

        await expect(transport.proposals.accept(item)).rejects.toThrow(/not applied/);

        expect(server.notes.size).toBe(1);
      });

      it("161: a retry's PATCH that never answers fails at the deadline, and a Disconnect behind it runs", async () => {
        const bridge = await approve(0x4a, "breq_behind");
        const item = await hungAccept();
        acceptsAnswered(200);
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const hung = hang((method) => method === "PATCH");

        const failed = expect(
          transport.proposals.accept(item, { body: "card text" } as never),
        ).rejects.toThrow(/Accepted, but your changes/);
        await vi.waitFor(() => expect(hung).toHaveLength(1));
        const revoking = transport.bridges.revoke(bridge.bridge_id);
        await vi.advanceTimersByTimeAsync(LOCKED_WRITE_TIMEOUT_MS);
        await failed;
        vi.useRealTimers();
        await revoking;

        const row = server.bridges.find((b) => b.bridge_id === bridge.bridge_id);
        expect(row?.revoked_at).not.toBeNull();
      });

      it("a first try refused takes back the note it made, and a retry makes it again", async () => {
        const item = await newNoteItem();
        acceptsAnswered(500, 200);

        await expect(transport.proposals.accept(item)).rejects.toMatchObject({ status: 500 });
        expect(server.notes.size).toBe(0);

        const id = await transport.proposals.accept(item);
        expect(theOnlyNote()).toBe(id);
      });
    });

    it("a failed head fetch starts no more, and the lock waits for what is out", async () => {
      await transport.folders.settings.set("work", "shared");
      for (let i = 0; i < 12; i++) {
        await transport.notes.createNote({ body: `${i}`, path: `work/${i}` });
      }
      let gets = 0;
      let release = () => {};
      const held = new Promise<void>((r) => {
        release = r;
      });
      around(async (method, path, _body, send) => {
        if (method !== "GET" || !/\/notes\/[^/]+$/.test(path)) return send();
        gets++;
        if (gets === 1) return json(500, { code: "server_error", message: "no" });
        await held;
        return send();
      });
      let settled = false;
      const unsharing = transport.folders.settings
        .set("work", null)
        .catch(() => undefined)
        .finally(() => {
          settled = true;
        });
      await vi.waitFor(() => expect(gets).toBe(6));
      for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 2));

      expect(settled).toBe(false);
      release();
      await unsharing;
      expect(gets).toBe(6);
    });

    it.each<[string, (a: ReturnType<typeof createApiClient>) => Promise<unknown>, boolean]>([
      ["a batch", (a) => a.notes.batch({ notes: [], docs: [] }), true],
      ["a create", (a) => a.notes.create({} as never), true],
      ["an accept", (a) => a.proposals.accept("p", {} as never), true],
      ["an approve", (a) => a.bridges.approve("r", "pair_b", "w", 1), true],
      ["a revoke", (a) => a.bridges.revoke("b"), true],
      ["a save, which is outside the lock", (a) => a.notes.patch("n", {} as never), false],
    ])("%s: bounded %#", async (_name, call, bounded) => {
      const signals: Array<AbortSignal | null | undefined> = [];
      const spy = globalThis.fetch as unknown as MockInstance<typeof fetch>;
      spy.mockImplementation(async (_input, init) => {
        signals.push(init?.signal);
        return json(200, {});
      });
      await call(createApiClient({ sessionStore: createTestSessionStore(), clientIdStore }));
      expect(signals).toHaveLength(1);
      expect(signals[0] != null).toBe(bounded);
    });
  });

  describe("a write that only reduces sharing and a document that will not open (spec 127)", () => {
    /** Serve this document junk until the returned function is called. */
    function junkDoc(name: string, account?: Record<string, unknown>) {
      let on = true;
      around(async (method, path, _body, send) => {
        const res = await send();
        if (!on || method !== "GET") return res;
        if (path.endsWith("/vault-docs")) {
          const docs = (await res.json()) as Array<{ name: string; payload: string }>;
          if (!docs.some((d) => d.name === name)) throw new Error(`no ${name} document`);
          return json(
            200,
            docs.map((d) => (d.name === name ? { ...d, payload: "bm90IGFuIGVudmVsb3Bl" } : d)),
          );
        }
        if (account && path.endsWith("/account")) {
          return json(200, { ...(await res.json()), ...account });
        }
        return res;
      });
      return () => {
        on = false;
      };
    }
    const batches = () => server.calls.filter((c) => c.path.endsWith("/notes/batch"));
    const WOULD_NOT_OPEN = /would not open/;

    it("a junk folders document does not stop a trash or a purge of a private note", async () => {
      await transport.folders.dirs.create("kept");
      const note = await transport.notes.createNote({ body: "x", path: "mine" });
      junkDoc("folders");

      await transport.notes.delete(note.note_id);
      expect(server.notes.get(note.note_id)?.deleted_at).not.toBeNull();

      await transport.notes.purge(note.note_id);
      expect(server.notes.has(note.note_id)).toBe(false);
    });

    it("a junk rules document does not stop a trash, and the trash plans nothing from them", async () => {
      await transport.folders.settings.set("work", "shared");
      const shared = await transport.notes.createNote({ body: "x", path: "work/a" });
      const other = await transport.notes.createNote({ body: "y", path: "work/b" });
      junkDoc("access_rules");
      const before = batches().length;

      await transport.notes.delete(shared.note_id);

      expect(server.notes.get(shared.note_id)?.deleted_at).not.toBeNull();
      expect(server.notes.get(other.note_id)?.deleted_at).toBeNull();
      const sent = batches().slice(before);
      expect(sent).toHaveLength(1);
      expect(sent[0]?.body).toMatchObject({ docs: [], doc_checks: [] });
      expect((sent[0]?.body as { notes: unknown[] }).notes).toEqual([
        { note_id: shared.note_id, expected_version: expect.any(Number), trashed: true },
      ]);
    });

    it("a junk bridges document does not stop a trash", async () => {
      await approve(0x21, "breq_trash");
      const note = await transport.notes.createNote({ body: "x", path: "mine" });
      junkDoc("bridges");

      await transport.notes.delete(note.note_id);

      expect(server.notes.get(note.note_id)?.deleted_at).not.toBeNull();
    });

    it("a junk folders document does not stop an un-share", async () => {
      await transport.folders.dirs.create("kept");
      await transport.folders.settings.set("work", "shared");
      const note = await transport.notes.createNote({ body: "x", path: "work/a" });
      expect(server.notes.get(note.note_id)?.seal_key).toBe(1);
      junkDoc("folders");

      await transport.folders.settings.set("work", null);

      expect(server.notes.get(note.note_id)?.seal_key).toBe(0);
      expect(server.notes.get(note.note_id)?.access).toBe("private");
    });

    it.each<[string, (t: Transport) => Promise<unknown>]>([
      ["set to private", (t) => t.folders.settings.set("work", "private")],
      ["deleted", (t) => t.folders.settings.delete("work")],
    ])("a junk folders document does not stop a rule being %s", async (_name, unshare) => {
      await transport.folders.dirs.create("kept");
      await transport.folders.settings.set("work", "shared");
      const note = await transport.notes.createNote({ body: "x", path: "work/a" });
      junkDoc("folders");

      await unshare(transport);

      expect(server.notes.get(note.note_id)?.seal_key).toBe(0);
    });

    /** Junk the document from the next read on, once the first batch was refused. */
    function refuseOnceThenJunk(name: string) {
      let on = false;
      around(async (method, path, _body, send) => {
        if (!on && method === "POST" && path.endsWith("/notes/batch")) {
          on = true;
          return json(409, { code: "conflict", message: "changed" });
        }
        const res = await send();
        if (!on || method !== "GET" || !path.endsWith("/vault-docs")) return res;
        const docs = (await res.json()) as Array<{ name: string; payload: string }>;
        return json(
          200,
          docs.map((d) => (d.name === name ? { ...d, payload: "bm90IGFuIGVudmVsb3Bl" } : d)),
        );
      });
    }

    it("a share whose retry reads a junk document is still refused", async () => {
      await transport.folders.dirs.create("kept");
      refuseOnceThenJunk("folders");

      await expect(transport.folders.settings.set("new", "shared")).rejects.toThrow(WOULD_NOT_OPEN);
    });

    it("a trash whose retry reads a junk document still lands", async () => {
      await transport.folders.dirs.create("kept");
      const note = await transport.notes.createNote({ body: "x", path: "mine" });
      refuseOnceThenJunk("folders");

      await transport.notes.delete(note.note_id);

      expect(server.notes.get(note.note_id)?.deleted_at).not.toBeNull();
    });

    it("an owed rotation: a junk bridges document refuses it, a junk folders document does not", async () => {
      await transport.folders.dirs.create("kept");
      await transport.folders.settings.set("work", "shared");
      const note = await transport.notes.createNote({ body: "x", path: "work/a" });
      const victim = await approve(0x28, "breq_owed");
      const read = await transport.notes.readBody(note.note_id, { fresh: true });
      const save = () =>
        transport.notes.patchBody(note.note_id, {
          body: "after",
          opCount: read.opCount + 1,
          previousSnapshotId: read.snapshotId,
        });
      const healRules = junkDoc("access_rules");
      await expect(transport.bridges.revoke(victim.bridge_id)).rejects.toThrow(/Disconnected/);
      healRules();

      const healPins = junkDoc("bridges");
      const before = batches().length;
      await expect(save()).rejects.toThrow(WOULD_NOT_OPEN);
      expect(batches()).toHaveLength(before);
      healPins();

      junkDoc("folders");
      await save().catch(() => undefined); // spec 117: the save itself conflicts
      expect(server.notes.get(note.note_id)?.seal_key).toBe(2);
    });

    it("a junk bridges document does not stop an un-share, and the rules for bridges go under this page's key", async () => {
      await transport.folders.settings.set("work", "shared");
      await approve(0x22, "breq_unshare");
      const note = await transport.notes.createNote({ body: "x", path: "work/a" });
      junkDoc("bridges");

      await transport.folders.settings.set("work", null);

      expect(server.notes.get(note.note_id)?.seal_key).toBe(0);
      const doc = server.docs.get("shared_rules");
      if (!doc) throw new Error("no shared rules");
      const key = await contentKey();
      expect(() =>
        decryptEnvelope(
          doc.payload,
          sharedKeyFor(key, 1),
          adForVaultDoc("shared_rules", doc.version),
        ),
      ).not.toThrow();
    });

    it("a junk bridges document and a key this page has not seen: the un-share is refused, nothing sent", async () => {
      await transport.folders.settings.set("work", "shared");
      await approve(0x22, "breq_unshare");
      const note = await transport.notes.createNote({ body: "x", path: "work/a" });
      junkDoc("bridges", { shared_key_version: 2 });
      const before = batches().length;

      await expect(transport.folders.settings.set("work", null)).rejects.toThrow(WOULD_NOT_OPEN);

      expect(batches()).toHaveLength(before);
      expect(server.notes.get(note.note_id)?.seal_key).toBe(1);
    });

    it("a junk bridges document: a rule removal that would raise a note is refused, not lost", async () => {
      await transport.folders.settings.set("work", "shared");
      await transport.folders.settings.set("work/mine", "private");
      await approve(0x23, "breq_raise");
      const note = await transport.notes.createNote({ body: "x", path: "work/mine/a" });
      expect(server.notes.get(note.note_id)?.seal_key).toBe(0);
      const heal = junkDoc("bridges");
      const before = batches().length;

      await expect(transport.folders.settings.set("work/mine", null)).rejects.toThrow(
        WOULD_NOT_OPEN,
      );
      expect(batches()).toHaveLength(before);

      heal();
      await transport.folders.settings.set("work/mine", null);
      expect(server.notes.get(note.note_id)?.seal_key).toBe(1);
    });

    it("a junk bridges document: a row on an older shared key is left out of an un-share", async () => {
      await transport.folders.settings.set("work", "shared");
      await transport.folders.settings.set("more", "shared");
      const old = await transport.notes.createNote({ body: "o", path: "more/o" });
      const un = await transport.notes.createNote({ body: "u", path: "work/u" });
      const victim = await approve(0x27, "breq_old");
      const row = server.notes.get(old.note_id);
      if (!row) throw new Error("note missing");
      const { meta, seal_key } = row;
      await transport.bridges.revoke(victim.bridge_id);
      row.meta = meta;
      row.seal_key = seal_key;
      await transport.notes.list();
      junkDoc("bridges", { shared_key_version: 2 });
      const before = batches().length;
      // Named as this page's key, so the rules can go under it.
      await transport.folders.settings.set("work", null);

      const sent = batches().slice(before)[0]?.body as { notes: Array<{ note_id: string }> };
      expect(sent.notes.map((n) => n.note_id)).toEqual([un.note_id]);
    });

    it("an un-share needs the rules it changes: refused, nothing sent", async () => {
      await transport.folders.settings.set("work", "shared");
      const note = await transport.notes.createNote({ body: "x", path: "work/a" });
      junkDoc("access_rules");
      const before = batches().length;

      // The app's own words, so the person is shown them.
      await expect(transport.folders.settings.set("work", null)).rejects.toMatchObject({
        message: expect.stringMatching(WOULD_NOT_OPEN),
        forPerson: true,
      });

      expect(batches()).toHaveLength(before);
      expect(server.notes.get(note.note_id)?.seal_key).toBe(1);
    });

    it("a junk folders document does not stop a revoke or its rotation", async () => {
      await transport.folders.dirs.create("kept");
      await transport.folders.settings.set("work", "shared");
      const note = await transport.notes.createNote({ body: "x", path: "work/a" });
      const victim = await approve(0x24, "breq_revoke");
      junkDoc("folders");

      await transport.bridges.revoke(victim.bridge_id);

      expect(server.notes.get(note.note_id)?.seal_key).toBe(2);
      const listed = await transport.bridges.list();
      expect(listed.find((b) => b.bridge_id === victim.bridge_id)?.revoked_at).not.toBeNull();
    });

    it("a junk rules document: the bridge is disconnected, and the rotation stays owed until they open", async () => {
      await transport.folders.settings.set("work", "shared");
      const note = await transport.notes.createNote({ body: "x", path: "work/a" });
      const victim = await approve(0x25, "breq_rotate");
      const read = await transport.notes.readBody(note.note_id, { fresh: true });
      const heal = junkDoc("access_rules");

      await expect(transport.bridges.revoke(victim.bridge_id)).rejects.toThrow(/Disconnected/);
      const listed = await transport.bridges.list();
      expect(listed.find((b) => b.bridge_id === victim.bridge_id)?.revoked_at).not.toBeNull();
      expect(server.notes.get(note.note_id)?.seal_key).toBe(1);
      // Owed: the save asks for the rotation first, and that needs the rules.
      const saves = () => server.calls.filter((c) => c.method === "PATCH").length;
      const before = saves();
      await expect(
        transport.notes.patchBody(note.note_id, {
          body: "after",
          opCount: read.opCount + 1,
          previousSnapshotId: read.snapshotId,
        }),
      ).rejects.toThrow(WOULD_NOT_OPEN);
      expect(saves()).toBe(before);

      heal();
      await transport.folders.settings.set("more", "shared");
      expect(server.notes.get(note.note_id)?.seal_key).toBe(2);
    });

    it("156: a junk bridges document does not stop a revoke: the DELETE goes, and the rotation waits for it to open", async () => {
      await transport.folders.settings.set("work", "shared");
      const note = await transport.notes.createNote({ body: "x", path: "work/a" });
      const kept = await approve(0x27, "breq_kept");
      const victim = await approve(0x26, "breq_pins");
      const heal = junkDoc("bridges");

      await expect(transport.bridges.revoke(victim.bridge_id)).rejects.toThrow(/Disconnected/);

      expect(server.calls.some((c) => c.method === "DELETE" && c.path.includes("/bridges/"))).toBe(
        true,
      );
      const listed = await transport.bridges.list();
      expect(listed.find((b) => b.bridge_id === victim.bridge_id)).toMatchObject({
        revoked_at: expect.any(String),
      });
      expect(listed.find((b) => b.bridge_id === victim.bridge_id)).not.toHaveProperty(
        "revoke_unconfirmed",
      );
      expect(server.sharedKeyVersion()).toBe(1);

      heal();
      await transport.folders.settings.set("more", "shared");
      expect(server.sharedKeyVersion()).toBe(2);
      expect(server.notes.get(note.note_id)?.seal_key).toBe(2);
      expect(server.bridges.find((b) => b.bridge_id === kept.bridge_id)?.shared_key_version).toBe(
        2,
      );
      expect(server.bridges.find((b) => b.bridge_id === victim.bridge_id)?.shared_key_version).toBe(
        1,
      );
    });

    it.each<[string, (t: Transport, id: string) => Promise<unknown>]>([
      ["a rename", (t, id) => t.notes.updateMetadata(id, { path: "renamed" })],
      ["a share", (t) => t.folders.settings.set("new", "shared")],
      ["a create", (t) => t.notes.createNote({ body: "n", path: "n" })],
      ["a folder create", (t) => t.folders.dirs.create("nope")],
    ])("anything else stays refused on a junk document: %s", async (_name, write) => {
      await transport.folders.dirs.create("kept");
      const note = await transport.notes.createNote({ body: "x", path: "mine" });
      junkDoc("folders");
      const sent = server.calls.length;

      await expect(write(transport, note.note_id)).rejects.toThrow(WOULD_NOT_OPEN);

      expect(server.calls.slice(sent).filter((c) => c.method !== "GET")).toEqual([]);
    });

    describe("while a rotation is owed", () => {
      /** A revoke that lands, and a rotation after it that does not. */
      async function oweARotation() {
        await approve(0x31, "breq_keep");
        const gone = await approve(0x32, "breq_gone");
        let fail = true;
        intercept((method, path, body) => {
          const b = body as { rotation?: unknown } | undefined;
          if (fail && method === "POST" && path.endsWith("/notes/batch") && b?.rotation) {
            fail = false;
            return json(500, { code: "internal", message: "down" });
          }
          return null;
        });
        await expect(transport.bridges.revoke(gone.bridge_id)).rejects.toThrow(/did not finish/);
      }

      it("a trash with a rule of its own lands and leaves the rule", async () => {
        const note = await transport.notes.createNote({ body: "x", path: "own/a" });
        await transport.folders.settings.set("own/a", "shared", "file");
        await oweARotation();
        const before = batches().length;

        await transport.notes.delete(note.note_id);

        expect(server.notes.get(note.note_id)?.deleted_at).not.toBeNull();
        const sent = batches().slice(before);
        expect(sent).toHaveLength(1);
        expect(sent[0]?.body).toMatchObject({ docs: [] });
        expect((sent[0]?.body as { notes: unknown[] }).notes).toEqual([
          { note_id: note.note_id, expected_version: expect.any(Number), trashed: true },
        ]);
      });

      it("a folder trash lands and leaves its rules", async () => {
        const inside = await transport.notes.createNote({ body: "x", path: "work/a" });
        await transport.folders.settings.set("work", "shared");
        await transport.folders.settings.set("work/a", "shared", "file");
        await oweARotation();
        const rules = server.docs.get("access_rules")?.version;

        await transport.folders.dirs.delete("work");

        expect(server.notes.get(inside.note_id)?.deleted_at).not.toBeNull();
        expect(server.docs.get("access_rules")?.version).toBe(rules);
      });
    });

    it("a junk rules document leaves a bridge-filed note awaiting its confirm alone", async () => {
      await transport.folders.settings.set("work", "trusted");
      const filed = await transport.notes.createNote({ body: "f", path: "work/f" });
      const trashed = await transport.notes.createNote({ body: "t", path: "work/t" });
      server.markBridgeCreated(filed.note_id);
      const heal = junkDoc("access_rules");
      await transport.notes.list();

      await transport.notes.delete(trashed.note_id);
      expect(server.notes.get(filed.note_id)?.level_confirmed).toBe(false);

      // The next write that can read them does confirm it.
      heal();
      await transport.notes.updateMetadata(trashed.note_id, {}).catch(() => undefined);
      await transport.notes.list();
      await vi.waitFor(() => expect(server.notes.get(filed.note_id)?.level_confirmed).toBe(true));
    });
  });

  describe("requests that outlast something else", () => {
    async function requestFor(fill: number, id: string) {
      const k = bridgeKey(fill);
      server.addBridgeRequest({
        request_id: id,
        public_key: k.b64,
        fingerprint: k.fingerprint,
        label: id,
      });
      const r = await transport.bridges.find(k.fingerprint);
      return r as NonNullable<typeof r>;
    }

    function failNextRotation() {
      let fail = true;
      intercept((method, path, body) => {
        if (method !== "POST" || !path.endsWith("/notes/batch")) return null;
        if ((body as { rotation?: unknown }).rotation === undefined || !fail) return null;
        fail = false;
        return json(500, { code: "internal", message: "down" });
      });
    }

    it("a lock during a revoke's own read leaves it pending, and the next rotation waits for it", async () => {
      await transport.notes.createNote({ body: "x", path: "work/a" });
      await transport.folders.settings.set("work", "shared");
      const kept = await approve(0xb1, "breq_a");
      const other = await approve(0xb2, "breq_b");
      let armed = true;
      around(async (method, path, _body, send) => {
        const res = await send();
        // The revoke's own read of the documents, just before its unpin.
        if (armed && method === "GET" && path.endsWith("/account")) {
          armed = false;
          transport.lock();
        }
        return res;
      });
      await expect(transport.bridges.revoke(kept.bridge_id)).rejects.toThrow();
      expect(server.bridges.find((b) => b.bridge_id === kept.bridge_id)?.revoked_at).toBeNull();
      await transport.unlock(SECRET);
      await transport.notes.list();

      await expect(transport.bridges.revoke(other.bridge_id)).rejects.toThrow(
        /Disconnect it again/,
      );
      expect(server.sharedKeyVersion()).toBe(1);

      await transport.bridges.revoke(kept.bridge_id);

      expect(server.sharedKeyVersion()).toBe(2);
      const row = server.bridges.find((b) => b.bridge_id === kept.bridge_id);
      expect(row?.shared_key_version).toBe(1);
    });

    it("a revoke during an approve waits for it, and its failed rotation keeps the new bridge pinned", async () => {
      await transport.notes.createNote({ body: "x", path: "work/a" });
      await transport.folders.settings.set("work", "shared");
      const kept = await approve(0xb3, "breq_a");
      const victim = await approve(0xb4, "breq_b");
      const request = await requestFor(0xb5, "breq_c");
      let revoking: Promise<void> | null = null;
      let failRotation = false;
      around(async (method, path, body, send) => {
        const isBatch = method === "POST" && path.endsWith("/notes/batch");
        if (isBatch && body?.rotation !== undefined && failRotation) {
          failRotation = false;
          return json(500, { code: "internal", message: "down" });
        }
        const res = await send();
        // The first batch here is the approve's pin.
        if (isBatch && body?.rotation === undefined && !revoking) {
          failRotation = true;
          revoking = transport.bridges.revoke(victim.bridge_id);
        }
        return res;
      });

      const fresh = await transport.bridges.approve(request, APPROVAL_SECRET);

      await expect(revoking).rejects.toThrow(/did not finish/);
      await transport.bridges.revoke(kept.bridge_id);
      expect(server.sharedKeyVersion()).toBe(2);
      expect(server.bridges.find((b) => b.bridge_id === fresh.bridge_id)?.shared_key_version).toBe(
        2,
      );
    });

    it("two approves at once while a rotation is owed both land, on one rotation", async () => {
      await transport.notes.createNote({ body: "x", path: "work/a" });
      await transport.folders.settings.set("work", "shared");
      const victim = await approve(0xb6, "breq_a");
      failNextRotation();
      await expect(transport.bridges.revoke(victim.bridge_id)).rejects.toThrow(/did not finish/);
      const first = await requestFor(0xb7, "breq_b");
      const second = await requestFor(0xb8, "breq_c");

      const [a, b] = await Promise.all([
        transport.bridges.approve(first, APPROVAL_SECRET),
        transport.bridges.approve(second, APPROVAL_SECRET),
      ]);

      expect(server.sharedKeyVersion()).toBe(2);
      for (const { bridge_id } of [a, b]) {
        const row = server.bridges.find((r) => r.bridge_id === bridge_id);
        expect(row?.shared_key_version).toBe(2);
      }
    });

    /** Give another tab's write a moment to run. Under the lock it waits for
     *  this tab instead, and is awaited at the end of the test. */
    const whileWaiting = <T>(other: Promise<T>) =>
      Promise.race([
        other.then(
          () => undefined,
          () => undefined,
        ),
        new Promise<void>((resolve) => setTimeout(resolve, 150)),
      ]);

    async function pinned(): Promise<ReadonlyArray<string>> {
      const key = await contentKey();
      const doc = server.docs.get("bridges");
      if (!doc) throw new Error("no bridges document");
      return decodeBridges(
        decryptEnvelope(doc.payload, key, adForVaultDoc("bridges", doc.version)),
      ).pins.map((p) => p.key);
    }

    it("110: a lock during a revoke's DELETE leaves the rotation owed by that account", async () => {
      await transport.notes.createNote({ body: "x", path: "work/a" });
      await transport.folders.settings.set("work", "shared");
      await approve(0xd1, "breq_a");
      const victim = await approve(0xd2, "breq_b");
      let locked = false;
      around(async (method, path, _body, send) => {
        const res = await send();
        if (method === "DELETE" && path.endsWith(`/${victim.bridge_id}`) && !locked) {
          locked = true;
          transport.lock();
        }
        return res;
      });
      await transport.bridges.revoke(victim.bridge_id).catch(() => undefined);
      expect(locked).toBe(true);
      await transport.unlock(SECRET);
      // A server that has stopped reporting the debt.
      const row = server.bridges.find((b) => b.bridge_id === victim.bridge_id);
      if (!row) throw new Error("bridge missing");
      row.shared_key_version = 0;

      const created = await transport.notes.createNote({ body: "new", path: "work/new" });

      expect(server.sharedKeyVersion()).toBe(2);
      expect(server.notes.get(created.note_id)?.seal_key).toBe(2);
    });

    describe("114: another tab's rotation between the documents and the account", () => {
      /** Answers the next read's two requests around another tab's rotation. */
      function splitRead(order: "documents first" | "account first", rotate: () => Promise<void>) {
        let armed = true;
        let rotated: Promise<void> | null = null;
        const rotation = () => {
          armed = false;
          rotated ??= rotate();
          return rotated;
        };
        around(async (method, path, _body, send) => {
          if (!armed || method !== "GET") return send();
          const first = order === "documents first" ? "/vault-docs" : "/account";
          const second = order === "documents first" ? "/account" : "/vault-docs";
          if (path.endsWith(first)) {
            const res = await send();
            await rotation();
            return res;
          }
          if (path.endsWith(second)) {
            await new Promise<void>((resolve) => setTimeout(resolve, 0));
            await rotation();
            return send();
          }
          return send();
        });
      }

      async function revokedElsewhere(victimId: string) {
        const other = await unlocked();
        await other.bridges.revoke(victimId);
        other.lock();
      }

      // A plain read takes no lock, so another tab's rotation can land between its
      // two requests. It no longer refuses: an older number blocks shared writes
      // only, until the next read, and a shared write reads inside the lock.
      it("a plain read, documents old and account new, does not refuse", async () => {
        await transport.notes.createNote({ body: "x", path: "work/a" });
        await transport.folders.settings.set("work", "shared");
        await approve(0xd3, "breq_a");
        const victim = await approve(0xd4, "breq_b");
        splitRead("documents first", () => revokedElsewhere(victim.bridge_id));
        await transport.folders.dirs.list();
      });

      it("a plain read, account old and documents new, does not refuse", async () => {
        await transport.notes.createNote({ body: "x", path: "work/a" });
        await transport.folders.settings.set("work", "shared");
        await approve(0xd5, "breq_a");
        const victim = await approve(0xd6, "breq_b");
        splitRead("account first", () => revokedElsewhere(victim.bridge_id));
        await transport.folders.dirs.list();
      });

      it("a plain read, both old with a newer listing, does not refuse", async () => {
        await transport.notes.createNote({ body: "x", path: "work/a" });
        await transport.folders.settings.set("work", "shared");
        await approve(0xd7, "breq_a");
        const victim = await approve(0xd8, "breq_b");
        let armed = true;
        around(async (method, path, _body, send) => {
          if (!armed || method !== "GET" || !path.endsWith("/vault-docs")) return send();
          armed = false;
          const [docs, account] = [await send(), await send()];
          void account;
          await revokedElsewhere(victim.bridge_id);
          await transport.notes.list();
          return docs;
        });
        await transport.folders.dirs.list();
      });

      it("a write and another tab's rotation at once do not give a false refusal", async () => {
        await transport.notes.createNote({ body: "x", path: "work/a" });
        await transport.folders.settings.set("work", "shared");
        await approve(0xd9, "breq_a");
        const victim = await approve(0xda, "breq_b");
        const other = await unlocked();
        let armed = true;
        around(async (method, path, _body, send) => {
          if (!armed || method !== "GET" || !path.endsWith("/vault-docs")) return send();
          armed = false;
          const res = await send();
          revoking = other.bridges.revoke(victim.bridge_id);
          await whileWaiting(revoking);
          return res;
        });
        let revoking: Promise<void> = Promise.resolve();

        await transport.folders.settings.set("later", "shared");
        await revoking;

        expect(server.sharedKeyVersion()).toBe(2);
        other.lock();
      });
    });

    it("115: another tab's rotation during an approve's POST leaves the new bridge pinned", async () => {
      await transport.notes.createNote({ body: "x", path: "work/a" });
      await transport.folders.settings.set("work", "shared");
      const kept = await approve(0xe1, "breq_a");
      const victim = await approve(0xe2, "breq_b");
      const request = await requestFor(0xe3, "breq_n");
      const other = await unlocked();
      let revoking: Promise<void> = Promise.resolve();
      let fired = false;
      around(async (method, path, _body, send) => {
        if (!fired && method === "POST" && path.endsWith("/approve")) {
          fired = true;
          revoking = other.bridges.revoke(victim.bridge_id);
          await whileWaiting(revoking);
        }
        return send();
      });

      const fresh = await transport.bridges.approve(request, APPROVAL_SECRET);
      await revoking;
      other.lock();
      await transport.bridges.revoke(kept.bridge_id);

      const row = server.bridges.find((b) => b.bridge_id === fresh.bridge_id);
      expect(row?.shared_key_version).toBe(server.sharedKeyVersion());
      expect(server.sharedKeyVersion()).toBe(3);
    });

    it("116: an approve and a revoke at once in one tab keep both pins", async () => {
      await transport.notes.createNote({ body: "x", path: "work/a" });
      await transport.folders.settings.set("work", "shared");
      const kept = await approve(0xe4, "breq_a");
      const victim = await approve(0xe5, "breq_b");
      const request = await requestFor(0xe6, "breq_n");

      await Promise.all([
        transport.bridges.approve(request, APPROVAL_SECRET),
        transport.bridges.revoke(victim.bridge_id),
      ]);

      const held = await pinned();
      expect(held).toContain(kept.public_key);
      expect(held).toContain(request.public_key);
      expect(held).not.toContain(victim.public_key);
    });

    it("116: a read that lands while another device's write crossed a batch's plan does not lend it the new version", async () => {
      await transport.notes.createNote({ body: "x", path: "work/a" });
      const note = await transport.notes.createNote({ body: "y", path: "more/b" });
      await transport.folders.settings.set("work", "shared");
      let moved = false;
      around(async (method, path, _body, send) => {
        if (!moved && method === "GET" && path.endsWith(`/notes/${note.note_id}`)) {
          moved = true;
          // Another device changes the rules while this batch fetches its heads,
          // and a plain read in this tab sees it.
          const other = await unlocked();
          await asAnotherDevice(() => other.folders.settings.set("elsewhere", "trusted"));
          other.lock();
          await transport.folders.dirs.list();
        }
        return send();
      });

      await transport.folders.settings.set("more", "shared");

      expect(moved).toBe(true);
      // The batch was refused and re-planned, so neither rule is lost.
      const key = await contentKey();
      const rules = decodeRules(
        decryptEnvelope(
          server.docs.get("access_rules")?.payload as string,
          key,
          adForVaultDoc("access_rules", server.docs.get("access_rules")?.version ?? 0),
        ),
      );
      expect(rules.map((r) => r.folder_path).sort()).toEqual(["elsewhere", "more", "work"]);
      key.fill(0);
    });

    // The rotation re-seals the head the save was based on, with the same text.
    it("117: a save that pays the owed rotation lands", async () => {
      const note = await transport.notes.createNote({ body: "x", path: "work/a" });
      await transport.folders.settings.set("work", "shared");
      const victim = await approve(0xe7, "breq_a");
      await transport.notes.list();
      const read = await transport.notes.readBody(note.note_id);
      failNextRotation();
      await expect(transport.bridges.revoke(victim.bridge_id)).rejects.toThrow(/did not finish/);

      const saved = await transport.notes.patchBody(note.note_id, {
        body: "typed",
        opCount: read.opCount + 1,
        previousSnapshotId: read.snapshotId,
      });

      expect(server.sharedKeyVersion()).toBe(2);
      const fresh = await unlocked();
      const head = await fresh.notes.readBody(note.note_id);
      expect(head).toMatchObject({ snapshotId: saved.snapshotId, body: "typed" });
      fresh.lock();
    });

    it("117: a save after this tab's rotation still conflicts with another device's write", async () => {
      const note = await transport.notes.createNote({ body: "x", path: "work/a" });
      await transport.folders.settings.set("work", "shared");
      const victim = await approve(0xe7, "breq_a");
      await transport.notes.list();
      const read = await transport.notes.readBody(note.note_id);
      failNextRotation();
      await expect(transport.bridges.revoke(victim.bridge_id)).rejects.toThrow(/did not finish/);
      await transport.bridges.revoke(victim.bridge_id).catch(() => undefined);
      const other = await unlocked();
      const theirs = await other.notes.readBody(note.note_id);
      await asAnotherDevice(() =>
        other.notes.patchBody(note.note_id, {
          body: "theirs",
          opCount: theirs.opCount + 1,
          previousSnapshotId: theirs.snapshotId,
        }),
      );
      other.lock();

      await expect(
        transport.notes.patchBody(note.note_id, {
          body: "typed",
          opCount: read.opCount + 1,
          previousSnapshotId: read.snapshotId,
        }),
      ).rejects.toMatchObject({ status: 409 });
    });

    it("120: another tab's rotation between an approve's pin and its wrap leaves the new bridge pinned", async () => {
      await transport.notes.createNote({ body: "x", path: "work/a" });
      await transport.folders.settings.set("work", "shared");
      const kept = await approve(0xe8, "breq_a");
      const victim = await approve(0xe9, "breq_b");
      const request = await requestFor(0xea, "breq_c");
      const other = await unlocked();
      let revoking: Promise<void> = Promise.resolve();
      let fired = false;
      around(async (method, path, _body, send) => {
        const res = await send();
        if (!fired && method === "POST" && path.endsWith("/notes/batch")) {
          fired = true;
          revoking = other.bridges.revoke(victim.bridge_id);
          await whileWaiting(revoking);
        }
        return res;
      });

      const fresh = await transport.bridges.approve(request, APPROVAL_SECRET);
      await revoking;
      other.lock();
      await transport.bridges.revoke(kept.bridge_id);

      const row = server.bridges.find((b) => b.bridge_id === fresh.bridge_id);
      expect(server.sharedKeyVersion()).toBe(3);
      expect(row?.shared_key_version).toBe(3);
      await transport.notes.createNote({ body: "after", path: "work/after" });
    });

    it("120: another device's rotation between an approve's pin and its wrap leaves the new bridge pinned", async () => {
      await transport.notes.createNote({ body: "x", path: "work/a" });
      await transport.folders.settings.set("work", "shared");
      const kept = await approve(0xeb, "breq_a");
      const victim = await approve(0xec, "breq_b");
      const request = await requestFor(0xed, "breq_c");
      const other = await unlocked();
      let fired = false;
      around(async (method, path, _body, send) => {
        const res = await send();
        if (!fired && method === "POST" && path.endsWith("/notes/batch")) {
          fired = true;
          await asAnotherDevice(() => other.bridges.revoke(victim.bridge_id));
        }
        return res;
      });

      const fresh = await transport.bridges.approve(request, APPROVAL_SECRET);
      other.lock();
      await transport.bridges.revoke(kept.bridge_id);

      const row = server.bridges.find((b) => b.bridge_id === fresh.bridge_id);
      expect(row?.shared_key_version).toBe(3);
      expect(await pinned()).toContain(request.public_key);
    });

    it("121: a late rotation answer does not clear the debt of a newer revoke", async () => {
      const note = await transport.notes.createNote({ body: "x", path: "work/a" });
      await transport.folders.settings.set("work", "shared");
      await approve(0xee, "breq_k");
      const first = await approve(0xef, "breq_a");
      const second = await approve(0xf0, "breq_b");
      await transport.notes.list();
      const read = await transport.notes.readBody(note.note_id);
      let release: () => void = () => undefined;
      const hold = new Promise<void>((resolve) => {
        release = resolve;
      });
      let rotations = 0;
      around(async (method, path, body, send) => {
        if (method !== "POST" || !path.endsWith("/notes/batch") || body?.rotation === undefined) {
          return send();
        }
        rotations++;
        if (rotations === 1) {
          const res = await send();
          await hold;
          return res;
        }
        if (rotations === 2) return json(500, { code: "internal", message: "down" });
        return send();
      });
      const revokingFirst = transport.bridges.revoke(first.bridge_id).catch(() => undefined);
      await vi.waitFor(() => expect(rotations).toBe(1));
      const revokingSecond = transport.bridges.revoke(second.bridge_id).catch(() => undefined);
      await whileWaiting(revokingSecond);
      release();
      await Promise.all([revokingFirst, revokingSecond]);
      const sent = server.calls.length;

      await transport.notes
        .patchBody(note.note_id, {
          body: "typed",
          opCount: read.opCount + 1,
          previousSnapshotId: read.snapshotId,
        })
        .catch(() => undefined);

      const keys = server.calls
        .slice(sent)
        .filter((c) => c.method === "PATCH")
        .map((c) => (c.body?.snapshot as { seal_key: number }).seal_key);
      expect(server.sharedKeyVersion()).toBe(3);
      expect(keys).not.toContain(2);
    });

    it("122: three creates at once while a rotation is owed all land, on one rotation", async () => {
      await transport.notes.createNote({ body: "x", path: "work/a" });
      await transport.folders.settings.set("work", "shared");
      const victim = await approve(0xf1, "breq_a");
      failNextRotation();
      await expect(transport.bridges.revoke(victim.bridge_id)).rejects.toThrow(/did not finish/);

      const created = await Promise.all([
        transport.notes.createNote({ body: "1", path: "work/one" }),
        transport.notes.createNote({ body: "2", path: "work/two" }),
        transport.notes.createNote({ body: "3", path: "work/three" }),
      ]);

      expect(server.sharedKeyVersion()).toBe(2);
      for (const { note_id } of created) expect(server.notes.get(note_id)?.seal_key).toBe(2);
    });

    it("123: a create during a held listing, then a rename, lands", async () => {
      await transport.notes.createNote({ body: "x", path: "work/a" });
      await transport.notes.list();
      let release: () => void = () => undefined;
      const hold = new Promise<void>((resolve) => {
        release = resolve;
      });
      let armed = true;
      around(async (method, path, _body, send) => {
        if (!armed || method !== "GET" || !path.endsWith("/account/notes")) return send();
        armed = false;
        const res = await send();
        await hold;
        return res;
      });
      const listing = transport.notes.list();
      await vi.waitFor(() => expect(armed).toBe(false));
      const created = await transport.notes.createNote({ body: "new", path: "new/note" });
      release();
      await listing;

      await transport.notes.updateMetadata(created.note_id, { path: "new/renamed" });
    });

    it("247: a held listing landing after a newer one keeps a just-created note", async () => {
      await transport.notes.createNote({ body: "x", path: "work/a" });
      await transport.notes.list();
      let release: () => void = () => undefined;
      const hold = new Promise<void>((resolve) => {
        release = resolve;
      });
      let armed = true;
      around(async (method, path, _body, send) => {
        if (!armed || method !== "GET" || !path.endsWith("/account/notes")) return send();
        armed = false;
        const res = await send();
        await hold;
        return res;
      });
      const listing = transport.notes.list();
      await vi.waitFor(() => expect(armed).toBe(false));
      const created = await transport.notes.createNote({ body: "new", path: "new/note" });
      // A write that lists afresh, so a listing newer than the create lands first.
      await transport.folders.settings.set("other", "private");
      release();
      await listing;

      await transport.notes.updateMetadata(created.note_id, { path: "new/renamed" });
    });

    /** The note's stored metadata opens under the content key, and a tab that
     *  has seen nothing lists it. */
    async function expectStillPrivateAndListed(noteId: string, key: Uint8Array) {
      const row = server.notes.get(noteId);
      if (!row?.meta) throw new Error("no metadata");
      expect(row.seal_key).toBe(0);
      expect(() => decryptEnvelope(row.meta as string, key, adForNoteMeta(noteId))).not.toThrow();
      const fresh = await unlocked();
      expect((await fresh.notes.list()).map((n) => n.note_id)).toContain(noteId);
      fresh.lock();
    }

    it("a rename after a listing that crossed this tab's save and another tab's un-share stays under 0", async () => {
      const key = await contentKey();
      const note = await transport.notes.createNote({ body: "x", path: "work/a" });
      await transport.folders.settings.set("work", "shared");
      const other = await unlocked();
      await transport.notes.list();
      const read = await transport.notes.readBody(note.note_id);
      let release: () => void = () => undefined;
      const hold = new Promise<void>((resolve) => {
        release = resolve;
      });
      let armed = true;
      around(async (method, path, _body, send) => {
        if (!armed || method !== "GET" || !path.endsWith("/account/notes")) return send();
        armed = false;
        await hold;
        return send();
      });
      const listing = transport.notes.list();
      await vi.waitFor(() => expect(armed).toBe(false));
      await transport.notes.patchBody(note.note_id, {
        body: "typed",
        opCount: read.opCount + 1,
        previousSnapshotId: read.snapshotId,
      });
      await other.folders.settings.set("work", null);
      expect(server.notes.get(note.note_id)?.seal_key).toBe(0);
      release();
      await listing;

      await transport.notes.updateMetadata(note.note_id, { frontmatter: { secret: "detail" } });

      await expectStillPrivateAndListed(note.note_id, key);
      other.lock();
      key.fill(0);
    });

    it("a rename after a save's late answer crossed this tab's own un-share stays under 0", async () => {
      const key = await contentKey();
      const note = await transport.notes.createNote({ body: "x", path: "work/a" });
      await transport.folders.settings.set("work", "shared");
      await transport.notes.list();
      const read = await transport.notes.readBody(note.note_id);
      let release: () => void = () => undefined;
      const hold = new Promise<void>((resolve) => {
        release = resolve;
      });
      let landed = false;
      around(async (method, _path, _body, send) => {
        if (method !== "PATCH") return send();
        const res = await send();
        landed = true;
        await hold;
        return res;
      });
      const save = transport.notes.patchBody(note.note_id, {
        body: "typed",
        opCount: read.opCount + 1,
        previousSnapshotId: read.snapshotId,
      });
      await vi.waitFor(() => expect(landed).toBe(true));
      await transport.folders.settings.set("work", null);
      expect(server.notes.get(note.note_id)?.seal_key).toBe(0);
      release();
      await save;

      await transport.notes.updateMetadata(note.note_id, { frontmatter: { secret: "detail" } });

      await expectStillPrivateAndListed(note.note_id, key);
      key.fill(0);
    });

    it("a rename of a shared row with no metadata does not lose the note", async () => {
      const key = await contentKey();
      const note = await transport.notes.createNote({ body: "x", path: "work/a" });
      await transport.folders.settings.set("work", "shared");
      const row = server.notes.get(note.note_id);
      if (!row) throw new Error("note missing");
      row.meta = null;
      const other = await unlocked();
      await other.notes.list();

      // With no metadata this page read it as having no place, so private: the rename
      // holds it there and takes the row to key 0 in the same write, so the metadata
      // under 0 is on a row under 0 and the note stays in every list.
      await other.notes.updateMetadata(note.note_id, { path: "work/renamed" });
      expect(row.seal_key).toBe(0);

      const fresh = await unlocked();
      expect((await fresh.notes.list()).map((n) => n.note_id)).toContain(note.note_id);
      fresh.lock();
      other.lock();
      key.fill(0);
    });

    it("a save that pays an owed rotation asks again, and goes by what the rotation read", async () => {
      const note = await transport.notes.createNote({ body: "x", path: "work/a" });
      await transport.folders.settings.set("work", "shared");
      const victim = await approve(0xc5, "breq_a");
      await transport.notes.list();
      const read = await transport.notes.readBody(note.note_id);
      failNextRotation();
      await expect(transport.bridges.revoke(victim.bridge_id)).rejects.toThrow(/did not finish/);
      const other = await unlocked();
      await other.folders.settings.set("work", null);
      other.lock();
      const sent = server.calls.length;

      await transport.notes
        .patchBody(note.note_id, {
          body: "private again",
          opCount: read.opCount + 1,
          previousSnapshotId: read.snapshotId,
        })
        .catch(() => undefined);

      const keys = server.calls
        .slice(sent)
        .filter((c) => c.method === "PATCH")
        .map((c) => (c.body?.snapshot as { seal_key: number }).seal_key);
      expect(keys).toEqual([0]);
    });

    it("an approve the server keeps refusing because the key moved stops after three tries", async () => {
      await transport.notes.createNote({ body: "x", path: "work/a" });
      await transport.folders.settings.set("work", "shared");
      const request = await requestFor(0xc6, "breq_a");
      let posts = 0;
      intercept((method, path) => {
        if (method !== "POST" || !path.endsWith("/approve")) return null;
        posts++;
        return json(409, { code: "conflict", message: "moved", details: {} });
      });

      await expect(transport.bridges.approve(request, APPROVAL_SECRET)).rejects.toMatchObject({
        status: 409,
      });

      expect(posts).toBe(3);
    });

    it("an approve refused for another reason is not sent again", async () => {
      await transport.notes.createNote({ body: "x", path: "work/a" });
      await transport.folders.settings.set("work", "shared");
      const request = await requestFor(0xc7, "breq_a");
      let posts = 0;
      intercept((method, path) => {
        if (method !== "POST" || !path.endsWith("/approve")) return null;
        posts++;
        return json(500, { code: "internal", message: "down" });
      });

      await expect(transport.bridges.approve(request, APPROVAL_SECRET)).rejects.toMatchObject({
        status: 500,
      });

      expect(posts).toBe(1);
    });

    it("a batch that lands after a lock says nothing about what the next unlock has opened", async () => {
      const key = await contentKey();
      const note = await transport.notes.createNote({ body: "x", path: "work/a" });
      await transport.notes.list();
      let release: () => void = () => undefined;
      const hold = new Promise<void>((resolve) => {
        release = resolve;
      });
      let landed = false;
      around(async (method, path, body, send) => {
        if (landed || method !== "POST" || !path.endsWith("/notes/batch")) return send();
        if (!Array.isArray(body?.notes) || (body.notes as unknown[]).length === 0) return send();
        const res = await send();
        landed = true;
        await hold;
        return res;
      });
      const sharing = transport.folders.settings.set("work", "shared");
      await vi.waitFor(() => expect(landed).toBe(true));
      transport.lock();
      const other = await unlocked();
      await asAnotherDevice(() => other.folders.settings.set("work", null));
      other.lock();
      await transport.unlock(SECRET);
      release();
      await sharing.catch(() => undefined);
      const keys = acceptEverything();

      await transport.proposals.accept({
        proposal: editProposal(note.note_id, "edit", key),
        body: "private again",
      } as never);

      expect(keys).toEqual([0]);
      key.fill(0);
    });

    it("an owed rotation that failed for one approve is tried again by the next", async () => {
      await transport.notes.createNote({ body: "x", path: "work/a" });
      await transport.folders.settings.set("work", "shared");
      const victim = await approve(0xc3, "breq_a");
      failNextRotation();
      await expect(transport.bridges.revoke(victim.bridge_id)).rejects.toThrow(/did not finish/);
      const request = await requestFor(0xc4, "breq_b");
      failNextRotation();
      await expect(transport.bridges.approve(request, APPROVAL_SECRET)).rejects.toMatchObject({
        status: 500,
      });

      const fresh = await transport.bridges.approve(request, APPROVAL_SECRET);

      expect(server.sharedKeyVersion()).toBe(2);
      expect(server.bridges.find((b) => b.bridge_id === fresh.bridge_id)?.shared_key_version).toBe(
        2,
      );
    });

    it("an approve the server refuses because the key moved wraps the current key", async () => {
      const note = await transport.notes.createNote({ body: "x", path: "work/a" });
      await transport.folders.settings.set("work", "shared");
      const victim = await approve(0xb9, "breq_a");
      await approve(0xba, "breq_b");
      const request = await requestFor(0xbb, "breq_c");
      const other = await unlocked();
      const versions: unknown[] = [];
      let moved = false;
      around(async (method, path, body, send) => {
        if (method === "POST" && path.includes("/bridges/requests/")) {
          versions.push(body?.shared_key_version);
          if (!moved) {
            moved = true;
            await asAnotherDevice(() => other.bridges.revoke(victim.bridge_id));
          }
        }
        return send();
      });

      const fresh = await transport.bridges.approve(request, APPROVAL_SECRET);

      expect(versions).toEqual([1, 2]);
      expect(server.bridges.find((b) => b.bridge_id === fresh.bridge_id)?.shared_key_version).toBe(
        2,
      );
      expect(server.notes.get(note.note_id)?.seal_key).toBe(2);
      other.lock();
    });

    it("a rotation that lands across a lock of the same account is recorded", async () => {
      const note = await transport.notes.createNote({ body: "x", path: "work/a" });
      await transport.folders.settings.set("work", "shared");
      await approve(0xbc, "breq_a");
      const victim = await approve(0xbd, "breq_b");
      let release: () => void = () => undefined;
      const hold = new Promise<void>((resolve) => {
        release = resolve;
      });
      let held = false;
      around(async (_method, path, body, send) => {
        if (held || !path.endsWith("/notes/batch") || body?.rotation === undefined) return send();
        held = true;
        const res = await send();
        await hold;
        return res;
      });
      const revoking = transport.bridges.revoke(victim.bridge_id);
      await vi.waitFor(() => expect(held).toBe(true));
      transport.lock();
      await transport.unlock(SECRET);
      release();
      await revoking.catch(() => undefined);
      expect(server.sharedKeyVersion()).toBe(2);
      await transport.notes.list();
      const read = await transport.notes.readBody(note.note_id);

      await transport.notes.patchBody(note.note_id, {
        body: "typed",
        opCount: read.opCount + 1,
        previousSnapshotId: read.snapshotId,
      });

      expect(server.sharedKeyVersion()).toBe(2);
      expect(server.notes.get(note.note_id)?.snapshot.seal_key).toBe(2);
    });

    it("a listing that started before this tab's own share does not lower the key", async () => {
      const note = await transport.notes.createNote({ body: "x", path: "work/a" });
      await transport.notes.list();
      let release: () => void = () => undefined;
      const hold = new Promise<void>((resolve) => {
        release = resolve;
      });
      let armed = true;
      around(async (method, path, _body, send) => {
        if (!armed || method !== "GET" || !path.endsWith("/account/notes")) return send();
        armed = false;
        const res = await send();
        await hold;
        return res;
      });
      const listing = transport.notes.list();
      await vi.waitFor(() => expect(armed).toBe(false));
      await transport.folders.settings.set("work", "shared");
      release();
      await listing;
      const read = await transport.notes.readBody(note.note_id, { fresh: true });

      await transport.notes.patchBody(note.note_id, {
        body: "typed",
        opCount: read.opCount + 1,
        previousSnapshotId: read.snapshotId,
      });

      expect(server.notes.get(note.note_id)?.snapshot.seal_key).toBe(1);
    });

    it("a lock forgets what was opened, so an accept after it goes by what it reads next", async () => {
      const key = await contentKey();
      const note = await transport.notes.createNote({ body: "x", path: "work/a" });
      await transport.folders.settings.set("work", "shared");
      await transport.notes.list();
      transport.lock();
      const other = await unlocked();
      await other.folders.settings.set("work", null);
      other.lock();
      await transport.unlock(SECRET);
      const keys = acceptEverything();

      await transport.proposals.accept({
        proposal: editProposal(note.note_id, "edit", key),
        body: "private again",
      } as never);

      expect(keys).toEqual([0]);
      key.fill(0);
    });

    it("an accept refused for another reason is not sent again", async () => {
      const key = await contentKey();
      const note = await transport.notes.createNote({ body: "x", path: "work/a" });
      await transport.notes.list();
      let accepts = 0;
      intercept((method, path) => {
        if (method !== "POST" || !path.endsWith("/proposals/prop_1/accept")) return null;
        accepts++;
        return json(409, {
          code: "conflict",
          message: "target note has been updated since this proposal was created",
          details: { current_head_op_id: "op_1", changed_paragraphs: [] },
        });
      });

      await expect(
        transport.proposals.accept({
          proposal: editProposal(note.note_id, "edit", key),
          body: "edit",
        } as never),
      ).rejects.toMatchObject({
        status: 409,
        message: expect.stringMatching(/since this proposal/),
      });

      expect(accepts).toBe(1);
      key.fill(0);
    });

    it("a save refused as stale only re-lists when a key was named, and a failed list does not hide the refusal", async () => {
      const note = await transport.notes.createNote({ body: "x", path: "work/a" });
      await transport.folders.settings.set("work", "shared");
      await transport.notes.list();
      const read = await transport.notes.readBody(note.note_id);
      let answer: unknown = { code: "conflict", message: "stale" };
      let lists = 0;
      let failLists = false;
      intercept((method, path) => {
        if (method === "GET" && path.endsWith("/account/notes")) {
          lists++;
          if (failLists) return json(500, { code: "internal", message: "down" });
        }
        if (method === "PATCH" && path.includes("/notes/")) return json(409, answer);
        return null;
      });
      const save = () =>
        transport.notes.patchBody(note.note_id, {
          body: "typed",
          opCount: read.opCount + 1,
          previousSnapshotId: read.snapshotId,
        });

      await expect(save()).rejects.toMatchObject({ status: 409 });
      expect(lists).toBe(0);

      answer = { code: "conflict", message: "named", details: { seal_key: 2 } };
      failLists = true;
      await expect(save()).rejects.toMatchObject({ status: 409, message: "named" });
      expect(lists).toBe(1);
    });

    it("an accept's re-read refuses when the documents disagree, and nothing is sent again", async () => {
      const key = await contentKey();
      const note = await transport.notes.createNote({ body: "x", path: "work/a" });
      await transport.folders.settings.set("work", "shared");
      const victim = await approve(0xbe, "breq_a");
      await approve(0xbf, "breq_b");
      await transport.notes.list();
      const other = await unlocked();
      server.acceptsFor(note.note_id);
      let accepts = 0;
      around(async (method, path, _body, send) => {
        if (method === "POST" && path.endsWith("/accept")) {
          accepts++;
          // Another device rotates after this write read its documents.
          await asAnotherDevice(() => other.bridges.revoke(victim.bridge_id));
        }
        const res = await send();
        if (!path.endsWith("/account") || method !== "GET" || accepts === 0) return res;
        return json(200, { ...(await res.json()), shared_key_version: 1 });
      });

      await expect(
        transport.proposals.accept({
          proposal: editProposal(note.note_id, "edit", key),
          body: "edit",
        } as never),
      ).rejects.toThrow();

      expect(accepts).toBe(1);
      other.lock();
      key.fill(0);
    });

    it("a failed rotation paid by a save surfaces as the transport's own error", async () => {
      const note = await transport.notes.createNote({ body: "x", path: "work/a" });
      await transport.folders.settings.set("work", "shared");
      const victim = await approve(0xc1, "breq_a");
      await transport.notes.list();
      const read = await transport.notes.readBody(note.note_id);
      failNextRotation();
      await expect(transport.bridges.revoke(victim.bridge_id)).rejects.toThrow(/did not finish/);
      server.injectBridge(bridgeKey(0xc2).b64);

      await expect(
        transport.notes.patchBody(note.note_id, {
          body: "typed",
          opCount: read.opCount + 1,
          previousSnapshotId: read.snapshotId,
        }),
      ).rejects.toMatchObject({
        status: expect.any(Number),
        message: expect.stringMatching(/did not approve/),
      });
    });
  });

  it("a key number that wraps at the key derivation names no key", async () => {
    const key = await contentKey();
    const a = await transport.notes.createNote({ body: "x", path: "work/a" });
    const b = await transport.notes.createNote({ body: "y", path: "work/b" });
    await transport.folders.settings.set("work", "shared");
    const rowA = server.notes.get(a.note_id);
    if (!rowA) throw new Error("note missing");
    // Sealed under key 1, which a revoked bridge is about to be left holding.
    const oldMeta = rowA.meta;
    await approve(0xd1, "breq_a");
    const victim = await approve(0xd2, "breq_b");
    await transport.bridges.revoke(victim.bridge_id);

    const other = await unlocked();
    for (const named of [2 ** 32 + 1, 1.5, -(2 ** 32) + 1]) {
      rowA.meta = oldMeta;
      rowA.seal_key = named;
      // Each of these derives key 1 if it reaches the derivation. One that names a
      // shared key is listed, unopened, only for removal.
      const listed = (await other.notes.list()).find((n) => n.note_id === a.note_id);
      if (listed) expect(listed).toMatchObject({ unreadable: true, path: null });
    }
    await other.folders.settings.list().catch(() => undefined);
    const keys = acceptEverything();

    await other.proposals.accept({
      proposal: editProposal(b.note_id, "edit", key),
      body: "secret after revoke",
    } as never);

    expect(keys).toEqual([2]);
    other.lock();
    key.fill(0);
  });

  it("a head that will not open names no key", async () => {
    const key = await contentKey();
    const note = await transport.notes.createNote({ body: "x", path: "work/a" });
    await transport.folders.settings.set("work", "shared");
    const row = server.notes.get(note.note_id);
    if (!row) throw new Error("note missing");
    const good = row.snapshot;
    row.snapshot = { ...good, payload: "bm90IGFuIGVudmVsb3Bl", seal_key: 7 };
    const other = await unlocked();
    await other.notes.list();
    await expect(other.notes.readBody(note.note_id)).rejects.toBeDefined();
    row.snapshot = good;
    const keys = acceptEverything();

    await other.proposals.accept({
      proposal: editProposal(note.note_id, "edit", key),
      body: "edit",
    } as never);

    expect(keys).toEqual([1]);
    other.lock();
    key.fill(0);
  });

  it("a save refused because another tab shared the note lands after the next read", async () => {
    const note = await transport.notes.createNote({ body: "x", path: "work/a" });
    const other = await unlocked();
    await other.notes.list();
    const read = await other.notes.readBody(note.note_id);
    await transport.notes.list();
    await transport.folders.settings.set("work", "shared");
    expect(server.notes.get(note.note_id)?.seal_key).toBe(1);

    await expect(
      other.notes.patchBody(note.note_id, {
        body: "typed",
        opCount: read.opCount + 1,
        previousSnapshotId: read.snapshotId,
      }),
    ).rejects.toMatchObject({ status: 409 });
    const again = await other.notes.readBody(note.note_id, { opened: true });
    await other.notes.patchBody(note.note_id, {
      body: "typed",
      opCount: again.opCount + 1,
      previousSnapshotId: again.snapshotId,
    });

    expect(server.notes.get(note.note_id)?.snapshot.seal_key).toBe(1);
    other.lock();
  });

  it("an accept refused because the key moved re-reads, and lands under the new key", async () => {
    const key = await contentKey();
    const note = await transport.notes.createNote({ body: "x", path: "work/a" });
    await transport.folders.settings.set("work", "shared");
    const other = await unlocked();
    await other.notes.list();
    await other.notes.readBody(note.note_id);
    await other.folders.settings.list();
    await approve(0xd5, "breq_a");
    const victim = await approve(0xd6, "breq_b");
    await transport.bridges.revoke(victim.bridge_id);
    // No read at all: this tab learns of the rotation from the refusal.
    server.acceptsFor(note.note_id);

    await other.proposals.accept({
      proposal: editProposal(note.note_id, "edit", key),
      body: "edit",
    } as never);

    expect(server.notes.get(note.note_id)?.snapshot.seal_key).toBe(2);
    other.lock();
    key.fill(0);
  });

  it("a move into a shared folder seals nothing under the old key while a rotation is owed", async () => {
    await transport.notes.createNote({ body: "x", path: "work/a" });
    const moving = await transport.notes.createNote({ body: "y", path: "more/b" });
    await transport.folders.settings.set("work", "shared");
    await approve(0xd7, "breq_a");
    const victim = await approve(0xd8, "breq_b");
    server.requireExactBridges(false);
    const sent: Array<{ rotation: boolean; keys: unknown[] }> = [];
    let failRotation = true;
    intercept((method, path, body) => {
      // The revoke is answered but not applied, so this server owes nothing.
      if (method === "DELETE" && path.endsWith(`/${victim.bridge_id}`)) {
        return new Response(null, { status: 204 });
      }
      if (method !== "POST" || !path.endsWith("/notes/batch")) return null;
      const b = body as { rotation?: unknown; notes?: Array<{ seal_key?: unknown }> };
      const rotation = b.rotation !== undefined;
      if (rotation && failRotation) {
        failRotation = false;
        return json(500, { code: "internal", message: "down" });
      }
      sent.push({ rotation, keys: (b.notes ?? []).map((n) => n.seal_key) });
      return null;
    });
    await expect(transport.bridges.revoke(victim.bridge_id)).rejects.toThrow(/did not finish/);
    sent.length = 0;

    // It stays private, so the move lands without the rotation.
    await transport.notes.updateMetadata(moving.note_id, { path: "work/b" });

    expect(sent.flatMap((b) => b.keys)).not.toContain(1);
    expect(server.notes.get(moving.note_id)).toMatchObject({ seal_key: 0, access: "private" });
  });

  it("109: a share whose head opens under a newer key seals nothing under the older one", async () => {
    const key = await contentKey();
    await transport.notes.createNote({ body: "x", path: "work/a" });
    const moving = await transport.notes.createNote({ body: "y", path: "more/b" });
    await transport.folders.settings.set("work", "shared");
    await approve(0xe1, "breq_a");
    // The server lists the note as private, yet hands over a head another tab
    // re-sealed under key 2 after a revoke at key 1.
    const snapshot_id = "snap_after_revoke";
    const head = {
      note_id: moving.note_id,
      snapshot_id,
      ciphertext: encryptEnvelope(
        new TextEncoder().encode("SECRET AFTER REVOKE"),
        sharedKeyFor(key, 2),
        adForSnapshot(moving.note_id, snapshot_id),
      ),
      seal_key: 2,
      nonce: "",
      associated_data: "",
      op_count: 1,
      created_at: "2026-11-03T00:00:00Z",
    };
    const sent: unknown[] = [];
    intercept((method, path, body) => {
      if (method === "GET" && path.endsWith(`/notes/${moving.note_id}`)) return json(200, head);
      if (method === "POST" && path.endsWith("/notes/batch")) {
        const b = body as { notes?: Array<{ note_id: string; seal_key?: unknown }> };
        sent.push(
          ...(b.notes ?? []).filter((n) => n.note_id === moving.note_id).map((n) => n.seal_key),
        );
      }
      return null;
    });

    // The key just opened is above the one the server reports: the plan is made
    // again and refused, with nothing sent under key 1.
    await expect(transport.folders.settings.set("more", "shared")).rejects.toThrow(
      /older shared key/,
    );

    expect(sent).not.toContain(1);
    expect(server.notes.get(moving.note_id)?.seal_key).toBe(0);
    key.fill(0);
  });

  it("a refused save drops the cached body, so the next open reads the new head", async () => {
    const note = await transport.notes.createNote({ body: "x", path: "work/a" });
    await transport.folders.settings.set("work", "shared");
    const other = await unlocked();
    await other.notes.list();
    const opened = await other.notes.readBody(note.note_id);
    await approve(0xd9, "breq_a");
    const victim = await approve(0xda, "breq_b");
    await transport.bridges.revoke(victim.bridge_id);
    // Documents only: this tab still takes the old head for the current one.
    await other.folders.settings.list();
    await expect(
      other.notes.patchBody(note.note_id, {
        body: "typed",
        opCount: opened.opCount + 1,
        previousSnapshotId: opened.snapshotId,
      }),
    ).rejects.toMatchObject({ status: 409 });

    const again = await other.notes.readBody(note.note_id);

    expect(again.snapshotId).toBe(server.notes.get(note.note_id)?.snapshot.snapshot_id);
    expect(again.snapshotId).not.toBe(opened.snapshotId);
    other.lock();
  });

  it("a note this tab could no longer open is shown as readable again once its head opens", async () => {
    const note = await transport.notes.createNote({ body: "x", path: "work/x" });
    await transport.folders.settings.set("work", "shared");
    server.markBridgeCreated(note.note_id);
    const row = server.notes.get(note.note_id);
    if (!row) throw new Error("note missing");
    const good = row.snapshot;
    row.snapshot = { ...good, payload: "bm90IGFuIGVudmVsb3Bl" };
    await transport.notes.list();
    await transport.folders.settings.set("work", null);
    await expect(transport.notes.list()).resolves.toContainEqual(
      expect.objectContaining({ note_id: note.note_id, unreadable: true }),
    );
    row.snapshot = good;

    await transport.notes.keep(note.note_id);

    const listed = await transport.notes.list();
    expect(listed.find((n) => n.note_id === note.note_id)?.unreadable).toBeUndefined();
  });

  it("a save this tab landed under the content key is not moved on by a later listing", async () => {
    const key = await contentKey();
    const note = await transport.notes.createNote({ body: "x", path: "work/a" });
    await transport.folders.settings.set("work", "shared");
    const row = server.notes.get(note.note_id);
    if (!row) throw new Error("note missing");
    const sharedMeta = row.meta;
    const other = await unlocked();
    await other.notes.list();
    await other.notes.readBody(note.note_id);
    await transport.folders.settings.set("work", null);
    await other.notes.list();
    // Listed under 0, read under 1: the save goes under 0.
    await other.notes.patchBody(note.note_id, {
      body: "private now",
      opCount: 2,
      previousSnapshotId: row.snapshot.snapshot_id,
    });
    // The server serves the note's details as they were while it was shared.
    row.meta = sharedMeta;
    row.seal_key = 1;
    await other.notes.list();
    const keys = acceptEverything();

    await other.proposals.accept({
      proposal: editProposal(note.note_id, "edit", key),
      body: "edit",
    } as never);

    expect(keys).toEqual([0]);
    other.lock();
    key.fill(0);
  });
});

describe("the seal gate, on the vault", () => {
  it("a rotation that lands after another account unlocks says nothing about that account", async () => {
    let account = "A";
    let land: ((res: { notes: never[]; docs: never[] }) => void) | undefined;
    const api = {
      proposals: { list: async () => [] },
      notes: {
        list: async () => [],
        batch: () =>
          new Promise((resolve) => {
            land = resolve;
          }),
      },
      vaultDocs: { list: async () => [] },
      account: { get: async () => ({ shared_key_version: 1 }) },
      bridges: { list: async () => [] },
    };
    const vault = createSealedVault({
      api: api as never,
      getKey: () => new Uint8Array(32).fill(1),
      getAccountId: () => account,
    });
    vault.gate.owe();
    const rotating = vault.writing((w) => w.rotateOwed());
    await vi.waitFor(() => expect(land).toBeDefined());
    account = "B";
    vault.clear();
    vault.gate.owe();

    land?.({ notes: [], docs: [] });
    await rotating;

    expect(vault.gate.version()).toBe(1);
    expect(vault.gate.shared()).toEqual({ ok: false, refusal: { code: "rotate_first" } });
  });
});

describe("sharing writes, on the vault", () => {
  const conflict = () =>
    new ApiErrorResponse(409, { code: "conflict", message: "the vault changed since it was read" });

  it("86: an owed rotation on the last attempt says the key change has to finish first", async () => {
    let batches = 0;
    const api = {
      notes: {
        list: async () => [],
        batch: async () => {
          batches++;
          if (batches === 2) vault.gate.owe();
          throw conflict();
        },
      },
      vaultDocs: { list: async () => [] },
      account: { get: async () => ({ shared_key_version: 1 }) },
      bridges: { list: async () => [] },
    };
    const vault = createSealedVault({
      api: api as never,
      getKey: () => new Uint8Array(32).fill(1),
      getAccountId: () => "A",
    });

    const refused = await vault
      .mutate(() => ({
        rules: [{ folder_path: "work", access: "shared", kind: "folder" }],
        shares: { key: "work", kind: "folder" },
      }))
      .catch((err: unknown) => err);

    expect(batches).toBe(2);
    expect(refused).toBeInstanceOf(ApiErrorResponse);
    expect(refused).toMatchObject({
      status: 409,
      // Not "conflict": surfaces answer that with their own changed-text dialog.
      code: "invalid_input",
      message: expect.stringMatching(/key change has to finish first/),
    });
  });

  it("a retry does not replay a write once another account has unlocked", async () => {
    let account = "A";
    let batches = 0;
    const api = {
      notes: {
        list: async () => [],
        batch: async () => {
          batches++;
          account = "B";
          vault.clear();
          throw conflict();
        },
      },
      vaultDocs: { list: async () => [] },
      account: { get: async () => ({ shared_key_version: 1 }) },
      bridges: { list: async () => [] },
    };
    const vault = createSealedVault({
      api: api as never,
      getKey: () => new Uint8Array(32).fill(1),
      getAccountId: () => account,
    });

    const write = vault.mutate(() => ({
      rules: [{ folder_path: "private-project", access: "shared", kind: "folder" }],
      shares: { key: "private-project", kind: "folder" },
    }));

    await expect(write).rejects.toBeInstanceOf(TransportLockedError);
    expect(batches).toBe(1);
  });

  it("a batch is not sent once another account has unlocked during its head fetches", async () => {
    let account = "A";
    let batches = 0;
    const key = new Uint8Array(32).fill(1);
    const api = {
      proposals: { list: async () => [] },
      notes: {
        list: async () => [
          {
            note_id: "n",
            meta: encryptEnvelope(
              new TextEncoder().encode(
                JSON.stringify({ v: 1, path: "work/secret", frontmatter: {}, structure: null }),
              ),
              sharedKeyFor(key, 1),
              adForNoteMeta("n"),
            ),
            meta_version: 1,
            access: "shared",
            seal_key: 1,
            deleted_at: null,
            created_at: "",
            updated_at: "",
            head_snapshot_id: "s",
          },
        ],
        get: async () => {
          account = "B";
          vault.clear();
          return { note_id: "n", snapshot_id: "s", ciphertext: "", seal_key: 1 };
        },
        batch: async () => {
          batches++;
          return { notes: [], docs: [] };
        },
      },
      vaultDocs: {
        list: async () => [],
      },
      account: { get: async () => ({ shared_key_version: 1 }) },
      bridges: { list: async () => [] },
    };
    const vault = createSealedVault({
      api: api as never,
      getKey: () => key,
      getAccountId: () => account,
    });

    vault.gate.owe();
    const held = vault.writing((w) => w.rotateOwed());

    await expect(held).rejects.toBeInstanceOf(TransportLockedError);
    expect(batches).toBe(0);
  });

  it("a write waiting for the lock does not run once another account has unlocked", async () => {
    let account = "A";
    let release: () => void = () => undefined;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const lists = { docs: 0 };
    const api = {
      notes: { list: async () => [] },
      vaultDocs: {
        list: async () => {
          lists.docs++;
          return [];
        },
      },
      account: { get: async () => ({ shared_key_version: 1 }) },
      bridges: { list: async () => [] },
    };
    const vault = createSealedVault({
      api: api as never,
      getKey: () => new Uint8Array(32).fill(1),
      getAccountId: () => account,
    });
    const holding = vault.writing(() => hold);
    const queued = vault.mutate(() => ({}));
    await vi.waitFor(() => expect(lists.docs).toBe(1));
    account = "B";
    vault.clear();
    release();

    await holding;
    await expect(queued).rejects.toBeInstanceOf(TransportLockedError);
    expect(lists.docs).toBe(1);
  });

  it("a step of a write held across another account's unlock is refused", async () => {
    let account = "A";
    const api = {
      notes: { list: async () => [] },
      vaultDocs: { list: async () => [] },
      account: { get: async () => ({ shared_key_version: 1 }) },
      bridges: { list: async () => [] },
    };
    const vault = createSealedVault({
      api: api as never,
      getKey: () => new Uint8Array(32).fill(1),
      getAccountId: () => account,
    });

    const held = vault.writing(async (w) => {
      account = "B";
      vault.clear();
      await w.mutate(() => ({}));
    });

    await expect(held).rejects.toBeInstanceOf(TransportLockedError);
  });

  it("the lock is named for the account", async () => {
    const asked: string[] = [];
    const real = navigator.locks.request.bind(navigator.locks);
    const spy = vi.spyOn(navigator.locks, "request").mockImplementation(((
      name: string,
      granted: never,
    ) => {
      asked.push(name);
      return (real as (n: string, g: never) => Promise<unknown>)(name, granted);
    }) as never);
    const api = {
      notes: { list: async () => [] },
      vaultDocs: { list: async () => [] },
      account: { get: async () => ({ shared_key_version: 1 }) },
      bridges: { list: async () => [] },
    };
    const vault = createSealedVault({
      api: api as never,
      getKey: () => new Uint8Array(32).fill(1),
      getAccountId: () => "A",
    });

    await vault.mutate(() => ({}));

    expect(asked.filter((name) => !name.startsWith("superstow-device-"))).toEqual([
      "superstow-sharing-A",
    ]);
    spy.mockRestore();
  });
});

describe("the note a proposal's accept makes", () => {
  const key = (fill: number) => new Uint8Array(32).fill(fill);

  it("is one id for one proposal, keyed, and one the server takes", async () => {
    const id = await noteIdForProposal(key(1), "prop_1");

    expect(id).toMatch(/^note_[0-9a-f]{32}$/);
    expect(await noteIdForProposal(key(1), "prop_1")).toBe(id);
    expect(await noteIdForProposal(key(1), "prop_2")).not.toBe(id);
    expect(await noteIdForProposal(key(2), "prop_1")).not.toBe(id);
  });
});

describe("the seal gate's rules", () => {
  const key = (k: number): Decision => ({ ok: true, key: k });
  const refused = (refusal: Extract<Decision, { ok: false }>["refusal"]): Decision => ({
    ok: false,
    refusal,
  });
  const ROTATE_FIRST = refused({ code: "rotate_first" });
  const QUARANTINED = refused({ code: "quarantined" });
  const listed = (noteId: string, sealKey: number, metaNull = false) => ({
    noteId,
    sealKey,
    metaNull,
  });

  /** A gate that has read the documents at version `v`, for account "A". */
  function at(v = 1): SealGate {
    const gate = createSealGate({ getAccountId: () => "A" });
    gate.observeDocs(v, v);
    return gate;
  }

  type Case = {
    readonly when: string;
    readonly arrange?: (g: SealGate) => void;
    readonly ask: (g: SealGate) => Decision | number;
    readonly answer: Decision | number;
    readonly v?: number;
  };
  const table = (cases: ReadonlyArray<Case>) =>
    it.each(cases.map((c) => [c.when, c] as const))("%s", (_when, c) => {
      const g = at(c.v);
      c.arrange?.(g);
      expect(c.ask(g)).toEqual(c.answer);
    });

  describe("G1: a private level, or a note last seen under key 0, is key 0", () => {
    table([
      { when: "a private new note", ask: (g) => g.create("private"), answer: key(0) },
      { when: "a private level", ask: (g) => g.keyFor("private"), answer: 0 },
      { when: "a private level in a rotation", ask: (g) => g.keyFor("private", true), answer: 0 },
      {
        when: "a save of a note last seen under 0",
        arrange: (g) => g.observeListing([listed("n", 0)], g.writeMark()),
        ask: (g) => g.body("n", "save"),
        answer: key(0),
      },
      {
        when: "metadata of a note last seen under 0",
        arrange: (g) => g.observeListing([listed("n", 0)], g.writeMark()),
        ask: (g) => g.note("n"),
        answer: key(0),
      },
      {
        when: "a note never seen",
        ask: (g) => g.body("n", "accept"),
        answer: key(0),
      },
      {
        when: "while a rotation is owed: private work goes on",
        arrange: (g) => {
          g.observeListing([listed("n", 0)], g.writeMark());
          g.owe();
        },
        ask: (g) => g.body("n", "save"),
        answer: key(0),
      },
    ]);
  });

  describe("G2: nothing shared while a rotation is owed", () => {
    const owing = (g: SealGate) => {
      g.observeListing([listed("n", 1)], g.writeMark());
      g.owe();
    };
    table([
      { when: "a shared seal", arrange: owing, ask: (g) => g.shared(), answer: ROTATE_FIRST },
      {
        when: "a new shared note",
        arrange: owing,
        ask: (g) => g.create("shared"),
        answer: ROTATE_FIRST,
      },
      { when: "a save", arrange: owing, ask: (g) => g.body("n", "save"), answer: ROTATE_FIRST },
      {
        when: "an accept",
        arrange: owing,
        ask: (g) => g.body("n", "accept"),
        answer: ROTATE_FIRST,
      },
      { when: "metadata", arrange: owing, ask: (g) => g.note("n"), answer: ROTATE_FIRST },
      {
        when: "not the rotation itself",
        arrange: owing,
        ask: (g) => g.shared(true),
        answer: key(2),
      },
    ]);
  });

  describe("G3: nothing new under a shared key on a note this page could not open", () => {
    const stuck = (g: SealGate) => {
      g.observeListing([listed("n", 1)], g.writeMark());
      g.quarantine("n");
    };
    table([
      { when: "a save", arrange: stuck, ask: (g) => g.body("n", "save"), answer: QUARANTINED },
      { when: "an accept", arrange: stuck, ask: (g) => g.body("n", "accept"), answer: QUARANTINED },
      { when: "metadata", arrange: stuck, ask: (g) => g.note("n"), answer: QUARANTINED },
      {
        when: "ahead of an owed rotation, which could not move it anyway",
        arrange: (g) => {
          stuck(g);
          g.owe();
        },
        ask: (g) => g.body("n", "save"),
        answer: QUARANTINED,
      },
      {
        when: "until a head opens again",
        arrange: (g) => {
          stuck(g);
          g.release("n");
        },
        ask: (g) => g.body("n", "save"),
        answer: key(1),
      },
    ]);
  });

  describe("G4: the shared key is the page's own version, never one the server names", () => {
    table([
      { when: "a new shared note", v: 3, ask: (g) => g.create("trusted"), answer: key(3) },
      { when: "a shared level", v: 3, ask: (g) => g.keyFor("shared"), answer: 3 },
      { when: "a rotation goes one above", v: 3, ask: (g) => g.shared(true), answer: key(4) },
      {
        when: "an accept after a listing named a newer key it opened under",
        v: 1,
        arrange: (g) => g.observeListing([listed("n", 1), listed("m", 2)], g.writeMark()),
        ask: (g) => g.body("n", "accept"),
        answer: key(2),
      },
      {
        when: "a body that opened under a newer key counts too",
        v: 1,
        arrange: (g) => {
          g.observeListing([listed("n", 1)], g.writeMark());
          g.observeBody("n", 2);
        },
        ask: (g) => g.body("n", "save"),
        answer: key(2),
      },
      {
        when: "a key named on a row with no metadata does not count",
        v: 1,
        arrange: (g) => g.observeListing([listed("n", 7, true)], g.writeMark()),
        ask: (g) => g.version(),
        answer: 1,
      },
    ]);
  });

  describe("G5: a save of a body read under an older key is read again", () => {
    table([
      {
        when: "read under 1, now 2",
        arrange: (g) => {
          g.observeListing([listed("n", 1)], g.writeMark());
          g.observeBody("n", 1);
          g.observeDocs(2, 2);
        },
        ask: (g) => g.body("n", "save"),
        answer: refused({ code: "stale_key", current: 2 }),
      },
      {
        when: "listed under 1 and not read, now 2",
        arrange: (g) => {
          g.observeListing([listed("n", 1)], g.writeMark());
          g.observeDocs(2, 2);
        },
        ask: (g) => g.body("n", "save"),
        answer: refused({ code: "stale_key", current: 2 }),
      },
      {
        when: "read under 1, re-read under 2",
        arrange: (g) => {
          g.observeListing([listed("n", 1)], g.writeMark());
          g.observeBody("n", 1);
          g.observeDocs(2, 2);
          g.observeBody("n", 2);
        },
        ask: (g) => g.body("n", "save"),
        answer: key(2),
      },
      {
        when: "an accept needs no earlier body, so it goes under the new key",
        arrange: (g) => {
          g.observeListing([listed("n", 1)], g.writeMark());
          g.observeBody("n", 1);
          g.observeDocs(2, 2);
        },
        ask: (g) => g.body("n", "accept"),
        answer: key(2),
      },
    ]);
  });

  describe("G6: last seen is the lower of the listing and the body read", () => {
    table([
      {
        when: "read under 1, then listed under 0",
        arrange: (g) => {
          g.observeBody("n", 1);
          g.observeListing([listed("n", 0)], g.writeMark());
        },
        ask: (g) => g.body("n", "accept"),
        answer: key(0),
      },
      {
        when: "read under 0, then listed under 1",
        arrange: (g) => {
          g.observeBody("n", 0);
          g.observeListing([listed("n", 1)], g.writeMark());
        },
        ask: (g) => g.body("n", "accept"),
        answer: key(0),
      },
      {
        when: "null metadata counts as 0, whatever key the row names",
        arrange: (g) => g.observeListing([listed("n", 1, true)], g.writeMark()),
        ask: (g) => g.body("n", "accept"),
        answer: key(0),
      },
      {
        when: "a row that no longer opens is out of the listing",
        arrange: (g) => {
          g.observeListing([listed("n", 1)], g.writeMark());
          g.observeListing([], g.writeMark());
        },
        ask: (g) => g.body("n", "accept"),
        answer: key(0),
      },
      {
        when: "this tab's own write names both",
        arrange: (g) => {
          g.observeBody("n", 0);
          g.observeListing([listed("n", 0)], g.writeMark());
          g.wrote("n", 1);
        },
        ask: (g) => g.body("n", "save"),
        answer: key(1),
      },
    ]);
  });

  describe("G7, G8: only the person's own act moves a note toward agents", () => {
    const wouldShare = { ok: false, refusal: { code: "would_share" } };

    it.each(["share", "move", "restore", "create"] as const)("%s may", (intent) => {
      const gate = at();
      expect(gate.raise(intent)).toEqual({ ok: true, key: 1 });
    });
    it.each(["automatic", "bridge-filed"] as const)("%s may not", (intent) => {
      const gate = at();
      expect(gate.raise(intent)).toEqual(wouldShare);
    });
    it("a rotation owed stops the ones that may", () => {
      const gate = at();
      gate.owe();
      expect(gate.raise("share")).toEqual({ ok: false, refusal: { code: "rotate_first" } });
      expect(gate.raise("automatic")).toEqual(wouldShare);
    });
    it("a create waits for an owed rotation only when it is shared", () => {
      const gate = at();
      gate.owe();
      expect(gate.create("private")).toEqual({ ok: true, key: 0 });
      expect(gate.create("shared")).toEqual({ ok: false, refusal: { code: "rotate_first" } });
    });
    it("a body the server refused under 0, with the gate still giving 0, would be a raise", () => {
      const gate = at();
      gate.observeListing([{ noteId: "n", sealKey: 1, metaNull: false }], gate.writeMark());
      gate.observeBody("n", 0);
      expect(gate.bodyAgain("n", "accept", 0)).toEqual(wouldShare);
    });
    it("a body the server refused under a key the gate still gives goes back to be read", () => {
      const gate = at();
      gate.observeListing([{ noteId: "n", sealKey: 1, metaNull: false }], gate.writeMark());
      gate.observeBody("n", 1);
      expect(gate.bodyAgain("n", "accept", 1)).toEqual({
        ok: false,
        refusal: { code: "stale_key", current: 1 },
      });
    });
    it("a body the gate now gives another key goes again", () => {
      const gate = at();
      gate.observeListing([{ noteId: "n", sealKey: 2, metaNull: false }], gate.writeMark());
      gate.observeBody("n", 1);
      expect(gate.bodyAgain("n", "accept", 1)).toEqual({ ok: true, key: 2 });
    });
  });

  describe("O3: a revoke's debt survives a lock while its request is out", () => {
    it("an owner owes for the account it started for", () => {
      let account: string | null = "A";
      const gate = createSealGate({ getAccountId: () => account });
      const owner = gate.owner();
      account = null;
      owner.owe();
      account = "A";
      expect(gate.shared()).toEqual({ ok: false, refusal: { code: "rotate_first" } });
    });
  });

  describe("G10: metadata on a row under an older key goes back to be re-planned", () => {
    table([
      {
        when: "the row is under 1, now 2",
        arrange: (g) => {
          g.observeListing([listed("n", 1)], g.writeMark());
          g.observeDocs(2, 2);
        },
        ask: (g) => g.note("n"),
        answer: refused({ code: "stale_key", current: 2 }),
      },
      {
        when: "the row is under the current key",
        v: 2,
        arrange: (g) => g.observeListing([listed("n", 2)], g.writeMark()),
        ask: (g) => g.note("n"),
        answer: key(2),
      },
      {
        when: "null metadata is on the content key, whatever the row names",
        arrange: (g) => g.observeListing([listed("n", 1, true)], g.writeMark()),
        ask: (g) => g.note("n"),
        answer: key(0),
      },
    ]);
  });

  describe("W5: from the click, before its write holds the lock", () => {
    it("a pin and any pin seen beside it with its key get no wrap, and nothing else changes", () => {
      const gate = createSealGate({ getAccountId: () => "ACRN-A" });
      gate.observePins([
        { bridge_id: "a", key: "k", auth: APPROVAL_SECRET },
        { bridge_id: "b", key: "k", auth: APPROVAL_SECRET },
        { bridge_id: "c", key: "other", auth: APPROVAL_SECRET },
      ]);
      const owner = gate.owner();

      owner.disconnectClicked("a");

      expect(gate.isDisconnecting("a")).toBe(true);
      expect(gate.isDisconnecting("b")).toBe(true);
      expect(gate.isDisconnecting("c")).toBe(false);
      // A write already running must not see a Disconnect half done.
      expect(gate.isRevoked("a")).toBe(false);
      expect(owner.pendingRevokes()).toEqual([]);
      expect(gate.shared().ok).toBe(true);

      owner.revoke("a");

      expect(gate.isDisconnecting("a")).toBe(false);
      expect(gate.isDisconnecting("b")).toBe(false);
      expect(gate.isRevoked("a")).toBe(true);
    });
  });

  describe("W1: a bridge is not given a key while a rotation is owed", () => {
    table([
      { when: "nothing owed", v: 2, ask: (g) => g.wrap(), answer: key(2) },
      { when: "owed", arrange: (g) => g.owe(), ask: (g) => g.wrap(), answer: ROTATE_FIRST },
      {
        when: "after the rotation, the next key",
        arrange: (g) => {
          g.owe();
          g.owner().rotated(2);
        },
        ask: (g) => g.wrap(),
        answer: key(2),
      },
    ]);
  });

  describe("O1: an older version from the server is refused, and moves nothing", () => {
    table([
      {
        when: "the next version",
        ask: (g) => g.observeDocs(2, 2),
        answer: key(2),
      },
      {
        when: "below the floor",
        v: 3,
        ask: (g) => g.observeDocs(2, 2),
        answer: refused({ code: "older_key", floor: 3 }),
      },
      {
        when: "a bridges document behind the reported version",
        ask: (g) => g.observeDocs(2, 1),
        answer: refused({ code: "older_key", floor: 1 }),
      },
      {
        when: "a bridges document ahead of the reported version",
        ask: (g) => g.observeDocs(1, 2),
        answer: refused({ code: "older_key", floor: 2 }),
      },
      {
        when: "below a key a listed row opened under",
        arrange: (g) => g.observeListing([listed("n", 2)], g.writeMark()),
        ask: (g) => g.observeDocs(1, 1),
        answer: refused({ code: "older_key", floor: 2 }),
      },
      {
        when: "a version that is not a number",
        ask: (g) => g.observeDocs("junk" as never, 1),
        answer: refused({ code: "older_key", floor: 1 }),
      },
      {
        when: "a version that is not a number does not touch the floor",
        v: 3,
        arrange: (g) => g.observeDocs("junk" as never, 3),
        ask: (g) => g.version(),
        answer: 3,
      },
      {
        when: "a refused version does not raise the floor",
        arrange: (g) => g.observeDocs(5, 1),
        ask: (g) => g.version(),
        answer: 1,
      },
    ]);
  });

  describe("G9: a note last seen under the content key, then listed on a shared key", () => {
    const gateWith = (level: "private" | "shared" | null) => {
      const g = createSealGate({ getAccountId: () => "A", levelOf: () => level });
      g.wrote("n", 0, "own/a");
      g.observeListing([listed("n", 1)], g.writeMark());
      return g;
    };

    it("a body stays on key 0 unless the rules give its last private place a level", () => {
      expect(gateWith("private").body("n", "accept")).toEqual({ ok: true, key: 0 });
      expect(gateWith(null).body("n", "accept")).toEqual({ ok: true, key: 0 });
      expect(gateWith("shared").body("n", "accept")).toEqual({ ok: true, key: 1 });
    });

    it("metadata does not go on top of it either", () => {
      expect(gateWith("private").note("n")).toEqual({
        ok: false,
        refusal: { code: "would_share" },
      });
      expect(gateWith("shared").note("n")).toEqual({ ok: true, key: 1 });
    });

    it("202: a listing's place only confirms or takes away the one this device wrote", () => {
      const levels = new Map([["own/a", "private" as const]]);
      const g = createSealGate({
        getAccountId: () => "A",
        levelOf: (p) => (p === null ? null : (levels.get(p) ?? "shared")),
      });
      g.wrote("n", 0, "own/a");
      const row = (path: string | null) => [{ noteId: "n", sealKey: 0, metaNull: false, path }];
      g.observeListing(row("own/a"), g.writeMark());
      g.observeListing(row("work/a"), g.writeMark());
      g.observeListing([listed("n", 1)], g.writeMark());
      expect(g.note("n")).toEqual({ ok: false, refusal: { code: "would_share" } });
      expect(g.body("n", "accept")).toEqual({ ok: true, key: 0 });
    });

    it("a tab whose copy is older does not take away the place another tab wrote", () => {
      let level: "private" | "shared" = "private";
      const tab = () =>
        createSealGate({ getAccountId: () => "A", levelOf: (p) => (p === null ? null : level) });
      const [a, b] = [tab(), tab()];
      a.wrote("n", 0, "inbox/a");
      b.wrote("n", 0, "inbox/a");
      a.wrote("n", 0, "own/a");
      b.observeListing(
        [{ noteId: "n", sealKey: 0, metaNull: false, path: "own/a" }],
        b.writeMark(),
      );
      a.owner().absorb(b.owner().record());
      level = "shared";
      a.observeListing([listed("n", 1)], a.writeMark());
      expect(a.note("n")).toEqual({ ok: true, key: 1 });
    });

    it("rules below their mark vouch for nothing", () => {
      const g = gateWith("shared");
      g.observeDocs(1, 1, new Map([["access_rules", 5]]));
      g.observeDocs(1, 1, new Map([["access_rules", 4]]));
      expect(g.body("n", "accept")).toEqual({ ok: true, key: 0 });
    });

    it("the body read under the shared key ends it", () => {
      const g = gateWith("private");
      g.observeBody("n", 1, true);
      expect(g.body("n", "save")).toEqual({ ok: true, key: 1 });
    });

    it("a save read under key 0 has to read again, since the head moved", () => {
      const g = gateWith("shared");
      g.observeBody("n", 0);
      expect(g.body("n", "save")).toEqual({
        ok: false,
        refusal: { code: "stale_key", current: 1 },
      });
    });

    it("this device's own write ends it", () => {
      const g = gateWith("private");
      g.wrote("n", 1);
      expect(g.body("n", "accept")).toEqual({ ok: true, key: 1 });
    });
  });

  describe("O1 and R: what stays open", () => {
    it("older_key refuses shared seals and wraps, and not key 0", () => {
      const g = createSealGate({ getAccountId: () => "A" });
      g.observeDocs(3, 3);
      g.observeDocs(2, 2);
      const older = { ok: false, refusal: { code: "older_key", floor: 3 } };
      expect(g.shared()).toEqual(older);
      expect(g.shared(true)).toEqual(older);
      expect(g.wrap()).toEqual(older);
      expect(g.create("shared")).toEqual(older);
      expect(g.create("private")).toEqual({ ok: true, key: 0 });
      g.observeListing([listed("n", 0)], g.writeMark());
      expect(g.body("n", "save")).toEqual({ ok: true, key: 0 });
      expect(g.note("n")).toEqual({ ok: true, key: 0 });
    });

    it("ends with a read that passes, and a document below its mark counts", () => {
      const g = createSealGate({ getAccountId: () => "A" });
      g.observeDocs(1, 1, new Map([["folders", 4]]));
      expect(g.observeDocs(1, 1, new Map([["folders", 3]])).ok).toBe(false);
      expect(g.shared().ok).toBe(false);
      expect(g.observeDocs(1, 1, new Map([["folders", 4]])).ok).toBe(true);
      expect(g.shared().ok).toBe(true);
    });

    it("no_record refuses shared writes, and Re-secure sharing too", () => {
      const g = createSealGate({ getAccountId: () => "A" });
      g.owner().recordFailed(true);
      g.owner().resecuring(true);
      expect(g.shared(true)).toEqual({ ok: false, refusal: { code: "no_record" } });
      expect(g.create("private")).toEqual({ ok: true, key: 0 });
    });
  });

  describe("O2: a lock keeps the device record per account, and drops what the next read shows", () => {
    table([
      {
        when: "the floor stays",
        v: 2,
        arrange: (g) => g.clear(),
        ask: (g) => g.observeDocs(1, 1),
        answer: refused({ code: "older_key", floor: 2 }),
      },
      {
        when: "an owed rotation stays",
        arrange: (g) => {
          g.owe();
          g.clear();
        },
        ask: (g) => g.shared(),
        answer: ROTATE_FIRST,
      },
      {
        when: "the last-seen keys go",
        arrange: (g) => {
          g.observeListing([listed("n", 1)], g.writeMark());
          g.observeBody("n", 1);
          g.clear();
        },
        ask: (g) => g.body("n", "accept"),
        answer: key(0),
      },
      {
        when: "the quarantine stays: the device record keeps it",
        arrange: (g) => {
          g.quarantine("n");
          g.clear();
          g.observeListing([listed("n", 1)], g.writeMark());
        },
        ask: (g) => g.note("n"),
        answer: { ok: false, refusal: { code: "quarantined" } },
      },
    ]);

    it("a revoke of unknown outcome stays across a lock, for its own account", () => {
      let account = "A";
      const g = createSealGate({ getAccountId: () => account });
      const owner = g.owner();
      owner.revoke("pair_a");
      g.clear();
      expect(g.owner().pendingRevokes().includes("pair_a")).toBe(true);
      expect(g.shared()).toEqual(ROTATE_FIRST);
      account = "B";
      expect(g.owner().pendingRevokes().includes("pair_a")).toBe(false);
      expect(g.shared()).toEqual(key(1));
      // Its outcome lands on the account it started for, whoever is unlocked.
      owner.revokeConfirmed("pair_a");
      account = "A";
      expect(g.owner().pendingRevokes().includes("pair_a")).toBe(false);
      expect(g.shared()).toEqual(key(1));
    });

    it("nothing in the gate takes a revoke back: seen gone or tried again, it stays revoked", () => {
      const g = at();
      const owner = g.owner();
      owner.revoke("pair_a");
      expect(owner.pendingRevokes()).toEqual(["pair_a"]);
      owner.revokeConfirmed("pair_a");
      expect(owner.pendingRevokes()).toEqual([]);
      expect(g.isRevoked("pair_a")).toBe(true);
      owner.revoke("pair_a");
      expect(owner.pendingRevokes()).toEqual(["pair_a"]);
      expect(g.isRevoked("pair_a")).toBe(true);
    });

    it("a revoke stays across a lock", () => {
      const g = at();
      g.owner().revoke("pk");
      g.clear();
      expect(g.isRevoked("pk")).toBe(true);
    });

    it("another account in the same page starts from its own state", () => {
      let account = "A";
      const g = createSealGate({ getAccountId: () => account });
      g.observeDocs(3, 3);
      g.owe();
      g.owner().revoke("pk");
      g.clear();
      account = "B";

      expect(g.observeDocs(1, 1)).toEqual(key(1));
      expect(g.shared()).toEqual(key(1));
      expect(g.isRevoked("pk")).toBe(false);

      g.clear();
      account = "A";
      expect(g.version()).toBe(3);
      expect(g.shared()).toEqual(ROTATE_FIRST);
      expect(g.isRevoked("pk")).toBe(true);
    });
  });

  describe("a listing that started before this tab's own write", () => {
    table([
      {
        when: "does not undo the write",
        arrange: (g) => {
          g.observeListing([listed("n", 0)], g.writeMark());
          const mark = g.writeMark();
          g.wrote("n", 1);
          g.observeListing([listed("n", 0)], mark);
        },
        ask: (g) => g.note("n"),
        answer: key(1),
      },
      {
        when: "started after the write, it stands",
        arrange: (g) => {
          g.wrote("n", 1);
          g.observeListing([listed("n", 0)], g.writeMark());
        },
        ask: (g) => g.note("n"),
        answer: key(0),
      },
      {
        when: "a lock drops the write",
        arrange: (g) => {
          g.wrote("n", 1);
          g.clear();
          g.observeListing([listed("n", 0)], -1);
        },
        ask: (g) => g.note("n"),
        answer: key(0),
      },
    ]);
  });

  describe("O3: a late answer", () => {
    table([
      {
        when: "for an older rotation does not lower the floor",
        v: 3,
        arrange: (g) => g.owner().rotated(2),
        ask: (g) => g.version(),
        answer: 3,
      },
    ]);
  });

  describe("O3: a landed rotation raises the floor and clears what was owed", () => {
    const rotated = (g: SealGate) => {
      g.owe();
      g.owner().rotated(2);
    };
    table([
      { when: "the version moves", arrange: rotated, ask: (g) => g.version(), answer: 2 },
      { when: "nothing is owed", arrange: rotated, ask: (g) => g.shared(), answer: key(2) },
      {
        when: "the old version is below the floor",
        arrange: rotated,
        ask: (g) => g.observeDocs(1, 1),
        answer: refused({ code: "older_key", floor: 2 }),
      },
      {
        when: "a re-sealed note is under the new key",
        arrange: (g) => {
          g.observeListing([listed("n", 1)], g.writeMark());
          g.wrote("n", 2);
          rotated(g);
        },
        ask: (g) => g.body("n", "save"),
        answer: key(2),
      },
    ]);
  });
});
