/**
 * The seal gate: end-to-end cases on the fake server, then one table per rule
 * on the gate alone.
 */

import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { createApiClient } from "@/lib/api/client";
import type { KdfParams, Proposal } from "@/lib/api/types";
import { clientIdStore } from "@/lib/client-id";
import {
  adForNoteMeta,
  adForProposal,
  decryptEnvelope,
  deriveKek,
  encryptEnvelope,
  fingerprintOf,
  unwrapContentKey,
} from "@/lib/crypto";
import { createTestSessionStore } from "@/lib/session/store";
import { createHttpTransport } from "@/lib/transport/http";
import { createSealGate, type Decision, type SealGate } from "@/lib/transport/seal-gate";
import { createSealedVault } from "@/lib/transport/sealed-vault";
import type { Transport } from "@/lib/transport/types";
import { type FakeServer, installFakeServer } from "./fake-server";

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
    return transport.bridges.approve(r as NonNullable<typeof r>);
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
      transport.bridges.approve(request as NonNullable<typeof request>),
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

    // The row no longer opens, so it is out of the list and nothing is sealed.
    expect(server.calls.slice(sent).filter((c) => c.path === "/notes/batch")).toEqual([]);
    expect(await transport.notes.list()).toEqual([]);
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
        // Another tab rotates, and this tab's list sees it mid-plan.
        await other.bridges.revoke(victim.bridge_id);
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

  it("a shared create while the server owes a rotation is refused there, and a private one lands", async () => {
    await transport.notes.createNote({ body: "x", path: "work/a" });
    await transport.folders.settings.set("work", "shared");
    const victim = await approve(0xa1, "breq_a");
    await approve(0xa2, "breq_b");
    // Another tab's revoke: this tab has not been told, and only the server's
    // own check stands in the way.
    const row = server.bridges.find((b) => b.bridge_id === victim.bridge_id);
    if (!row) throw new Error("bridge missing");
    row.revoked_at = "2026-11-02T00:00:00Z";
    const before = server.notes.size;

    await expect(
      transport.notes.createNote({ body: "new", path: "work/new" }),
    ).rejects.toMatchObject({ status: 409, details: { rotation_owed: true } });
    expect(server.notes.size).toBe(before);

    const open = await transport.notes.createNote({ body: "mine", path: "x/new" });
    expect(server.notes.get(open.note_id)?.seal_key).toBe(0);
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

    it("a lock during a revoke's unpin leaves the bridge connected and pinned", async () => {
      await transport.notes.createNote({ body: "x", path: "work/a" });
      await transport.folders.settings.set("work", "shared");
      const kept = await approve(0xb1, "breq_a");
      const other = await approve(0xb2, "breq_b");
      let lists = 0;
      around(async (method, path, _body, send) => {
        const res = await send();
        // The second list is the unpin's own, just before its write.
        if (method === "GET" && path.endsWith("/bridges") && ++lists === 2) transport.lock();
        return res;
      });
      await expect(transport.bridges.revoke(kept.bridge_id)).rejects.toThrow();
      expect(server.bridges.find((b) => b.bridge_id === kept.bridge_id)?.revoked_at).toBeNull();
      await transport.unlock(SECRET);
      await transport.notes.list();

      await transport.bridges.revoke(other.bridge_id);

      expect(server.sharedKeyVersion()).toBe(2);
      const row = server.bridges.find((b) => b.bridge_id === kept.bridge_id);
      expect(row?.shared_key_version).toBe(2);
    });

    it("a revoke whose rotation fails between an approve's pin and its wrap keeps the new bridge pinned", async () => {
      await transport.notes.createNote({ body: "x", path: "work/a" });
      await transport.folders.settings.set("work", "shared");
      const kept = await approve(0xb3, "breq_a");
      const victim = await approve(0xb4, "breq_b");
      const request = await requestFor(0xb5, "breq_c");
      let fired = false;
      let failRotation = false;
      around(async (method, path, body, send) => {
        const isBatch = method === "POST" && path.endsWith("/notes/batch");
        if (isBatch && body?.rotation !== undefined && failRotation) {
          failRotation = false;
          return json(500, { code: "internal", message: "down" });
        }
        const res = await send();
        // The first batch here is the approve's pin.
        if (isBatch && body?.rotation === undefined && !fired) {
          fired = true;
          failRotation = true;
          await transport.bridges.revoke(victim.bridge_id).catch(() => undefined);
        }
        return res;
      });

      const fresh = await transport.bridges.approve(request);

      expect(fired).toBe(true);
      expect(server.sharedKeyVersion()).toBe(2);
      expect(server.bridges.find((b) => b.bridge_id === fresh.bridge_id)?.shared_key_version).toBe(
        2,
      );
      await transport.bridges.revoke(kept.bridge_id);
      expect(server.sharedKeyVersion()).toBe(3);
      expect(server.bridges.find((b) => b.bridge_id === fresh.bridge_id)?.shared_key_version).toBe(
        3,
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
        transport.bridges.approve(first),
        transport.bridges.approve(second),
      ]);

      expect(server.sharedKeyVersion()).toBe(2);
      for (const { bridge_id } of [a, b]) {
        const row = server.bridges.find((r) => r.bridge_id === bridge_id);
        expect(row?.shared_key_version).toBe(2);
      }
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

      await other.notes.updateMetadata(note.note_id, { path: "work/renamed" });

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

      await expect(transport.bridges.approve(request)).rejects.toMatchObject({ status: 409 });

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

      await expect(transport.bridges.approve(request)).rejects.toMatchObject({ status: 500 });

      expect(posts).toBe(1);
    });

    it("an approve that finds a rotation owed every time stops after three tries", async () => {
      await transport.notes.createNote({ body: "x", path: "work/a" });
      await transport.folders.settings.set("work", "shared");
      const victims = [
        await approve(0xc8, "breq_a"),
        await approve(0xc9, "breq_b"),
        await approve(0xca, "breq_c"),
      ];
      const request = await requestFor(0xcb, "breq_d");
      let failRotation = false;
      let inRevoke = false;
      around(async (method, path, body, send) => {
        const isBatch = method === "POST" && path.endsWith("/notes/batch");
        if (isBatch && body?.rotation !== undefined && failRotation) {
          failRotation = false;
          return json(500, { code: "internal", message: "down" });
        }
        const res = await send();
        const victim = victims[0];
        if (isBatch && body?.rotation === undefined && !inRevoke && victim) {
          victims.shift();
          inRevoke = true;
          failRotation = true;
          await transport.bridges.revoke(victim.bridge_id).catch(() => undefined);
          inRevoke = false;
        }
        return res;
      });

      await expect(transport.bridges.approve(request)).rejects.toThrow(/kept changing/);

      expect(victims).toEqual([]);
      expect(server.bridges.some((b) => b.label === "breq_d")).toBe(false);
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
      await other.folders.settings.set("work", null);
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
      await expect(transport.bridges.approve(request)).rejects.toMatchObject({ status: 500 });

      const fresh = await transport.bridges.approve(request);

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
            await other.bridges.revoke(victim.bridge_id);
          }
        }
        return send();
      });

      const fresh = await transport.bridges.approve(request);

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
      await other.bridges.revoke(victim.bridge_id);
      other.lock();
      server.acceptsFor(note.note_id);
      let accepts = 0;
      around(async (method, path, _body, send) => {
        if (method === "POST" && path.endsWith("/accept")) accepts++;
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
      // Each of these derives key 1 if it reaches the derivation.
      const opened = (await other.notes.list()).map((n) => n.note_id);
      expect(opened).not.toContain(a.note_id);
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
    const again = await other.notes.readBody(note.note_id);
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

  it("a re-seal onto a shared key waits for an owed rotation, though the server never asks", async () => {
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

    // A move, not a rule change: only the re-seal asks for the shared key.
    await transport.notes.updateMetadata(moving.note_id, { path: "work/b" });

    expect(sent[0]?.rotation).toBe(true);
    expect(sent.flatMap((b) => b.keys)).not.toContain(1);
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
    const rotating = vault.rotate([]);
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

  describe("O2: a lock keeps the floor, owed and revoked per account, and drops the rest", () => {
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
        when: "the quarantine goes",
        arrange: (g) => {
          g.quarantine("n");
          g.clear();
          g.observeListing([listed("n", 1)], g.writeMark());
        },
        ask: (g) => g.note("n"),
        answer: key(1),
      },
    ]);

    it("a revoke stays across a lock", () => {
      const g = at();
      g.revoke("pk");
      g.clear();
      expect(g.isRevoked("pk")).toBe(true);
    });

    it("another account in the same page starts from its own state", () => {
      let account = "A";
      const g = createSealGate({ getAccountId: () => account });
      g.observeDocs(3, 3);
      g.owe();
      g.revoke("pk");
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
