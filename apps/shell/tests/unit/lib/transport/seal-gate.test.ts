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
import type { Proposal } from "@/lib/api/types";
import {
  adForNoteMeta,
  adForProposal,
  adForSnapshot,
  adForVaultDoc,
  decryptEnvelope,
  encryptEnvelope,
  noteIdForProposal,
  sharedKeyFor,
} from "@/lib/crypto";
import { decodeBridges, decodeRules } from "@/lib/folders/vault-docs";
import { encodeMeta } from "@/lib/notes/sealed-meta";
import { TransportLockedError } from "@/lib/transport/errors";
import { createSealGate, type Decision, type SealGate } from "@/lib/transport/seal-gate";
import { createSealedVault, SHARING_WRITE_BUDGET_MS } from "@/lib/transport/sealed-vault";
import type { Transport } from "@/lib/transport/types";
import { asAnotherDevice } from "../../../support/web-locks";
import { APPROVAL_SECRET, type FakeServer, installFakeServer, reboundDoc } from "./fake-server";
import {
  approveBridge,
  bridgeKey,
  contentKey as contentKeyOn,
  intercept,
  json,
  TEST_KDF as KDF,
  TEST_SECRET as SECRET,
  unlockedHttpTransport as unlocked,
} from "./harness";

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

/** A request that hangs as a real one does: only an abort ends it. Hangs the first match. */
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

/** Bytes that are not an envelope: a head or metadata that will not open. */
const JUNK = "bm90IGFuIGVudmVsb3Bl";

/** Serves note `id`'s head as junk while the returned switch is on (it starts on). */
function junkHeadOf(id: string) {
  let on = true;
  around(async (method, path, _body, send) => {
    const res = await send();
    if (!on || method !== "GET" || !path.endsWith(`/notes/${id}`)) return res;
    return json(200, { ...(await res.json()), ciphertext: JUNK });
  });
  return (next: boolean) => {
    on = next;
  };
}

/** A few turns of the event loop, for writes a request starts on its own. */
async function quiet() {
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 2));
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

  /** A pending bridge request for the key made of `fill`, as this page finds it. */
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

  const approve = (fill: number, id: string) => approveBridge(server, transport, fill, id);
  const contentKey = () => contentKeyOn(server);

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

  /** Makes a note at `path` and shares its top folder (key 1). */
  async function sharedNote(path = "work/a", body = "x") {
    const note = await transport.notes.createNote({ body, path });
    await transport.folders.settings.set(path.split("/")[0] as string, "shared");
    return note;
  }

  /**
   * Approves two bridges and disconnects the second, so the shared key moves on
   * by one. Returns the bridge kept and the one disconnected.
   */
  async function rotateOnce(fills: readonly [number, number] = [0xe1, 0xe2]) {
    const kept = await approve(fills[0], `breq_${fills[0].toString(16)}`);
    const victim = await approve(fills[1], `breq_${fills[1].toString(16)}`);
    await transport.bridges.revoke(victim.bridge_id);
    return { kept, victim };
  }

  /** Refuses the next `times` rotation batches with a 500 (all of them by default). */
  function failRotations(times = Number.POSITIVE_INFINITY) {
    let left = times;
    intercept((method, path, body) => {
      if (method !== "POST" || !path.endsWith("/notes/batch")) return null;
      if ((body as { rotation?: unknown }).rotation === undefined || left <= 0) return null;
      left--;
      return json(500, { code: "internal", message: "down" });
    });
  }

  /** The person types `body` into note `id` in tab `t`: a fresh read, then a save on it. */
  async function typeInto(t: Transport, id: string, body: string) {
    const read = await t.notes.readBody(id, { fresh: true });
    return t.notes.patchBody(id, {
      body,
      opCount: read.opCount + 1,
      previousSnapshotId: read.snapshotId,
    });
  }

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

  /** The requests sent after call `from`, optionally only those of `method`. */
  function sentSince(from: number, method?: string) {
    return server.calls.slice(from).filter((c) => method === undefined || c.method === method);
  }

  /** What batches sent after call `from` carried for `noteId`. */
  function batchedFor(from: number, noteId: string) {
    return sentSince(from, "POST")
      .filter((c) => c.path.endsWith("/notes/batch"))
      .flatMap((c) => (c.body?.notes as Array<{ note_id: string; meta?: string }>) ?? [])
      .filter((n) => n.note_id === noteId);
  }

  /** The rotation batches sent after call `from`. */
  function rotationsSince(from: number) {
    return sentSince(from, "POST").filter((c) => c.body?.rotation !== undefined);
  }

  /** How the latest listing shows note `id`, if at all. */
  const listedAs = async (id: string) =>
    (await transport.notes.list()).find((n) => n.note_id === id);

  /** Note `id` is in the latest listing, and not as unreadable. */
  async function expectListedReadable(id: string) {
    const listed = await listedAs(id);
    expect(listed).toBeDefined();
    expect(listed?.unreadable).toBeUndefined();
  }

  /** The bridge keys pinned in the bridges document ([] when there is none). */
  async function pinned(): Promise<ReadonlyArray<string>> {
    const doc = server.docs.get("bridges");
    if (!doc) return [];
    const key = await contentKey();
    return decodeBridges(
      decryptEnvelope(doc.payload, key, adForVaultDoc("bridges", doc.version)),
    ).pins.map((p) => p.key);
  }

  describe("the shared key floor and an owed rotation", () => {
    it("a lock and unlock in the same page keeps the shared key floor", async () => {
      const note = await sharedNote();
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

    it("a bridge approved while a rotation is owed is given the next key and kept in the rotations after it", async () => {
      await sharedNote();
      const kept = await approve(0x84, "breq_a");
      const victim = await approve(0x85, "breq_b");
      failRotations(1);
      await expect(transport.bridges.revoke(victim.bridge_id)).rejects.toThrow(/did not finish/);
      const wrapOf = (id: string) => server.bridges.find((b) => b.bridge_id === id);

      const fresh = await approve(0x86, "breq_c");
      expect(server.sharedKeyVersion()).toBe(2);
      expect(wrapOf(fresh.bridge_id)?.shared_key_version).toBe(2);

      await transport.bridges.revoke(kept.bridge_id);
      expect(server.sharedKeyVersion()).toBe(3);
      expect(wrapOf(fresh.bridge_id)?.shared_key_version).toBe(3);
    });

    it("a rotation that cannot land refuses the approve before anything is pinned or wrapped", async () => {
      await sharedNote();
      const victim = await approve(0x87, "breq_a");
      failRotations();
      await expect(transport.bridges.revoke(victim.bridge_id)).rejects.toThrow(/did not finish/);
      const pins = server.docs.get("bridges");
      const request = await requestFor(0x88, "breq_b");

      await expect(transport.bridges.approve(request, APPROVAL_SECRET)).rejects.toMatchObject({
        status: 500,
      });

      expect(server.bridges.some((b) => b.public_key === bridgeKey(0x88).b64)).toBe(false);
      expect(server.docs.get("bridges")).toEqual(pins);
    });

    it("a rotation the server owes and this tab was not told of: a private create lands with no rotation, a shared create rotates, then lands", async () => {
      await sharedNote();
      const victim = await approve(0xa1, "breq_a");
      await approve(0xa2, "breq_b");
      // Another tab's revoke: this tab has not been told, and only the server's
      // own check stands in the way.
      const row = server.bridges.find((b) => b.bridge_id === victim.bridge_id);
      if (!row) throw new Error("bridge missing");
      row.revoked_at = "2026-11-02T00:00:00Z";

      const open = await transport.notes.createNote({ body: "mine", path: "x/new" });
      expect(server.notes.get(open.note_id)?.seal_key).toBe(0);
      expect(server.sharedKeyVersion()).toBe(1);

      const created = await transport.notes.createNote({ body: "new", path: "work/new" });
      expect(server.sharedKeyVersion()).toBe(2);
      expect(server.notes.get(created.note_id)?.seal_key).toBe(2);
    });

    it("a batch is planned again when the shared key moves while its heads are fetched", async () => {
      await transport.notes.createNote({ body: "x", path: "work/a" });
      const note = await transport.notes.createNote({ body: "y", path: "more/b" });
      await transport.folders.settings.set("work", "shared");
      const other = await unlocked();
      await approve(0xb1, "breq_a");
      const victim = await approve(0xb2, "breq_b");
      let moved = false;
      const keys: unknown[] = [];
      around(async (method, path, body, send) => {
        if (!moved && method === "GET" && path.endsWith(`/notes/${note.note_id}`)) {
          moved = true;
          // Another device rotates, and this tab's list sees it mid-plan.
          await asAnotherDevice(() => other.bridges.revoke(victim.bridge_id));
          await transport.notes.list();
        }
        if (method === "POST" && path.endsWith("/notes/batch")) {
          const notes = body?.notes as Array<{ note_id: string; seal_key?: number }>;
          keys.push(...notes.filter((n) => n.note_id === note.note_id).map((n) => n.seal_key));
        }
        return send();
      });

      await transport.folders.settings.set("more", "shared");

      expect(moved).toBe(true);
      expect(keys).toEqual([2]);
      expect(server.notes.get(note.note_id)?.seal_key).toBe(2);
      other.lock();
    });
  });

  describe("a save or an accept is sealed under the key this page read, never one the server names", () => {
    /** Every create from now on is answered as if the server had filed it under key 1. */
    function createAnswersNameKey1() {
      around(async (method, path, _body, send) => {
        const res = await send();
        if (method !== "POST" || !path.endsWith("/notes")) return res;
        return json(201, { ...(await res.json()), seal_key: 1 });
      });
    }

    it.each([
      {
        when: "a note listed with no metadata, on the shared key it names, to a tab that never read it",
        arrange: async () => {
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
          const other = await unlocked();
          await other.notes.list();
          return { other, noteId: note.note_id };
        },
      },
      {
        when: "a fresher listing that un-shares the note, after its body was read under the shared key",
        arrange: async () => {
          const note = await sharedNote();
          const other = await unlocked();
          await other.notes.list();
          await other.notes.readBody(note.note_id);
          await transport.folders.settings.set("work", null);
          expect(server.notes.get(note.note_id)?.seal_key).toBe(0);
          await other.notes.list();
          await other.folders.settings.list();
          return { other, noteId: note.note_id };
        },
      },
    ])("an accept goes under key 0 after $when", async ({ arrange }) => {
      const key = await contentKey();
      const { other, noteId } = await arrange();
      const keys = acceptEverything();

      await other.proposals
        .accept({ proposal: editProposal(noteId, "edit", key), body: "edit" } as never)
        .catch(() => undefined);

      expect(keys).toEqual([0]);
      other.lock();
      key.fill(0);
    });

    it("an accept after another tab's rotation lands under the new key, though this tab's notes list is stale", async () => {
      const key = await contentKey();
      const note = await sharedNote();
      const other = await unlocked();
      await other.notes.list();
      await other.notes.readBody(note.note_id);
      await rotateOnce([0x71, 0x72]);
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

    it("a save read under an older key than the notes list names is refused, with nothing sent, until the note is read again, then lands under the new key", async () => {
      const note = await sharedNote();
      const other = await unlocked();
      await other.notes.list();
      const opened = await other.notes.readBody(note.note_id);
      await rotateOnce([0xa1, 0xa2]);
      // Notes only: the listing names key 2, the documents are not re-read.
      await other.notes.list();
      const save = (previousSnapshotId: string, opCount: number) =>
        other.notes.patchBody(note.note_id, { body: "typed", opCount, previousSnapshotId });

      await expect(save(opened.snapshotId, opened.opCount + 1)).rejects.toMatchObject({
        status: 409,
      });
      // A second try without reading is not moved forward on its own.
      await expect(save(opened.snapshotId, opened.opCount + 1)).rejects.toMatchObject({
        status: 409,
      });
      // Nothing at all under key 1 or any other key.
      expect(sentSince(0, "PATCH")).toEqual([]);

      const again = await other.notes.readBody(note.note_id);
      await save(again.snapshotId, again.opCount + 1);

      expect(server.notes.get(note.note_id)?.snapshot.seal_key).toBe(2);
      other.lock();
    });

    it.each([
      {
        when: "a note just made in a shared folder saves under the shared key",
        make: async () => {
          await sharedNote();
          return transport.notes.createNote({ body: "y", path: "work/b" });
        },
        sealKey: 1,
      },
      {
        when: "a private note whose create answer names a shared key saves under key 0",
        make: async () => {
          createAnswersNameKey1();
          return transport.notes.createNote({ body: "private", path: "x/a" });
        },
        sealKey: 0,
      },
    ])("$when, with no listing first", async ({ make, sealKey }) => {
      const note = await make();
      const head = server.notes.get(note.note_id)?.snapshot.snapshot_id as string;

      await transport.notes.patchBody(note.note_id, {
        body: "typed",
        opCount: 1,
        previousSnapshotId: head,
      });

      expect(server.notes.get(note.note_id)?.snapshot.snapshot_id).not.toBe(head);
      expect(server.notes.get(note.note_id)?.snapshot.seal_key).toBe(sealKey);
    });

    it.each([
      {
        when: "an unreadable bridge note un-shared since",
        arrange: async () => {
          const note = await sharedNote("work/x");
          server.markBridgeCreated(note.note_id);
          const row = server.notes.get(note.note_id);
          if (!row) throw new Error("note missing");
          row.snapshot = { ...row.snapshot, payload: JUNK };
          await transport.notes.list();
          await transport.folders.settings.set("work", null);
          expect(server.notes.get(note.note_id)?.seal_key).toBe(1);
          return note.note_id;
        },
        check: async (change: Promise<unknown>) => {
          await expect(change).rejects.toThrow(/could not be opened/);
        },
      },
      {
        when: "a note whose create answer named a shared key, listed on it",
        arrange: async () => {
          createAnswersNameKey1();
          const note = await transport.notes.createNote({ body: "private", path: "x/a" });
          const row = server.notes.get(note.note_id);
          if (!row) throw new Error("note missing");
          row.seal_key = 1;
          await transport.notes.list();
          return note.note_id;
        },
        check: async (change: Promise<unknown>, noteId: string, sent: number) => {
          await change.catch(() => undefined);
          // The row no longer opens, so it is listed only for removal and nothing is sealed.
          expect(sentSince(sent).filter((c) => c.path === "/notes/batch")).toEqual([]);
          expect(await transport.notes.list()).toEqual([
            expect.objectContaining({ note_id: noteId, unreadable: true, path: null }),
          ]);
        },
      },
    ])("new details on $when are not sealed under the shared key", async ({ arrange, check }) => {
      const noteId = await arrange();
      const sent = server.calls.length;

      await check(
        transport.notes.updateMetadata(noteId, { frontmatter: { secret: "new private detail" } }),
        noteId,
        sent,
      );

      expect(batchedFor(sent, noteId).filter((n) => n.meta !== undefined)).toEqual([]);
    });
  });

  describe("a row listed with no metadata keeps its key and the metadata the server holds", () => {
    /** The bridge the rotation row disconnects. */
    let victim = "";

    it.each([
      {
        when: "a listing of it starts no write of its own",
        shared: false,
        act: async (noteId: string, sent: number) => {
          const listed = await transport.notes.list();
          await quiet();
          expect(listed.map((n) => n.note_id)).toContain(noteId);
          // The list's access check reads the rules once. A write it started would
          // read them again, under the lock, to write nothing.
          const docReads = sentSince(sent, "GET").filter((c) => c.path.endsWith("/vault-docs"));
          expect(docReads).toHaveLength(1);
        },
      },
      {
        when: "a rule change on another folder does not re-seal it",
        shared: false,
        act: async () => {
          await transport.notes.createNote({ body: "other", path: "y/b" });
          await transport.notes.list();
          await transport.folders.settings.set("y", "shared");
        },
      },
      {
        when: "a rotation that meets it on a shared row moves nothing",
        shared: true,
        act: async (_noteId: string, sent: number) => {
          await transport.notes.list();
          await expect(transport.bridges.revoke(victim)).rejects.toThrow(/did not finish/);
          // Refused here, not left to a server that might take a rotation leaving it behind.
          expect(rotationsSince(sent)).toEqual([]);
          expect(server.sharedKeyVersion()).toBe(1);
        },
      },
    ])("$when", async ({ shared, act }) => {
      const note = shared
        ? await sharedNote()
        : await transport.notes.createNote({ body: "private", path: "x/a" });
      if (shared) {
        await approve(0x8a, "breq_a");
        victim = (await approve(0x8b, "breq_b")).bridge_id;
      }
      const row = server.notes.get(note.note_id);
      if (!row) throw new Error("note missing");
      const sealed = row.meta;
      listedWithoutMeta(note.note_id, shared ? {} : { seal_key: 1, access: "private" });
      const sent = server.calls.length;

      await act(note.note_id, sent);

      expect(batchedFor(sent, note.note_id)).toEqual([]);
      expect(row.meta).toBe(sealed);
    });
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
      expect((await listedAs(note.note_id))?.path).toBe(C1_PATH);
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

      await rotateOnce([0x91, 0x92]);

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

  describe("a note this page cannot read stays where it is", () => {
    function rowOf(id: string) {
      const row = server.notes.get(id);
      if (!row) throw new Error("note missing");
      return row;
    }
    type Row = ReturnType<typeof rowOf>;

    /** Note metadata `fields`, sealed for note `id` under `key`. */
    const sealedMeta = (id: string, fields: unknown, key: Uint8Array) =>
      encryptEnvelope(new TextEncoder().encode(JSON.stringify(fields)), key, adForNoteMeta(id));

    /** A note filed under the shared key whose metadata opens and will not decode. */
    async function undecodable(
      id: string,
      fields: Record<string, unknown>,
      from: "bridge" | "row" = "bridge",
    ) {
      const key = await contentKey();
      server.notes.set(id, {
        note_id: id,
        meta: sealedMeta(id, { v: 1, ...fields }, sharedKeyFor(key, 1)),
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
      return rowOf(id);
    }

    /** A note a connected bridge filed, with metadata no key opens. */
    async function unopenable(id: string, fields: Record<string, unknown> = {}) {
      const row = await undecodable(id, { path: "work/x" });
      row.meta = JUNK;
      Object.assign(row, fields);
      return row;
    }

    /** A private note whose metadata opens under the content key, from a newer client. */
    function newerFormat(id: string, key: Uint8Array) {
      server.notes.set(id, {
        note_id: id,
        meta: sealedMeta(id, { v: 2, path: "newer/client", extra: true }, key),
        meta_version: 1,
        access: "private",
        seal_key: 0,
        deleted_at: null,
        updated_at: "2026-11-03T00:00:00Z",
        snapshot: { snapshot_id: "s_1", payload: "", op_count: 0, seal_key: 0 },
      });
      return rowOf(id);
    }

    describe("metadata that will not open or decode", () => {
      type Want = "left out" | { is: Record<string, unknown>; unset?: ReadonlyArray<string> };

      /** One listing, and one with the trash, checked against `want` per note. */
      async function expectListed(want: Record<string, Want>) {
        const plain = await transport.notes.list();
        const all = (await transport.notes.list({ include_deleted: true })).map((n) => n.note_id);
        for (const [id, w] of Object.entries(want)) {
          if (w === "left out") {
            expect(all, id).not.toContain(id);
            continue;
          }
          const got = plain.find((n) => n.note_id === id) as Record<string, unknown> | undefined;
          expect(got, id).toMatchObject(w.is);
          for (const field of w.unset ?? []) expect(got?.[field], `${id} ${field}`).toBeUndefined();
        }
      }

      it("is listed as unreadable for removal only while something could act on it", async () => {
        const key = await contentKey();
        const mine = await sharedNote("work/a");
        const real = rowOf(mine.note_id).meta;
        rowOf(mine.note_id).meta = sealedMeta(mine.note_id, { v: 99 }, sharedKeyFor(key, 1));
        await undecodable("bridge_undecodable", { path: "journal/x" });
        await undecodable("plain_undecodable", { path: "work/x", frontmatter: {} }, "row");
        const privateJunk = await undecodable("private_junk", { path: "work/x" }, "row");
        Object.assign(privateJunk, { meta: JUNK, access: "private", seal_key: 0 });
        (await undecodable("shared_junk", { path: "work/x" }, "row")).meta = JUNK;
        await unopenable("bridge_junk");
        await unopenable("past_derivation", { seal_key: 2 ** 32 + 1 });
        newerFormat("newer_format", key);
        const later = {
          confirmed: await unopenable("confirmed"),
          confirmedPrivate: await unopenable("confirmed_private"),
          trashed: await unopenable("trashed"),
          unnamedPrivate: await unopenable("unnamed_private"),
          removed: await unopenable("removed"),
          opens: await unopenable("opens"),
        };
        await undecodable("decodes_again", { path: "work/x" });
        const unreadable = { unreadable: true };
        const unreadableForRemoval = { is: { unreadable: true, path: null } };
        const waiting = { unreadable: true, landed_outside_trusted: true, path: null };

        await expectListed({
          bridge_undecodable: { is: waiting },
          plain_undecodable: { is: unreadable, unset: ["landed_outside_trusted"] },
          private_junk: "left out",
          shared_junk: {
            is: { unreadable: true, path: null, frontmatter: {} },
            unset: ["landed_outside_trusted"],
          },
          bridge_junk: { is: { ...waiting, origin: { pairing_id: "pair_bridge" } } },
          past_derivation: { is: unreadable },
          newer_format: { is: unreadable },
          confirmed: { is: waiting },
          removed: { is: waiting },
          decodes_again: { is: waiting },
          [mine.note_id]: { is: unreadable },
        });

        // A row on a shared key stays listed, since a rotation must move it.
        later.confirmed.level_confirmed = true;
        Object.assign(later.confirmedPrivate, {
          level_confirmed: true,
          access: "private",
          seal_key: 0,
        });
        later.trashed.deleted_at = "2026-11-03T00:00:00Z";
        Object.assign(later.unnamedPrivate, { origin: undefined, access: "private", seal_key: 0 });
        await transport.notes.delete("removed");
        later.opens.meta = sealedMeta(
          "opens",
          { v: 1, path: "work/x", frontmatter: {}, structure: null },
          sharedKeyFor(key, 1),
        );
        await undecodable("decodes_again", { path: "work/x", frontmatter: {}, structure: null });
        rowOf(mine.note_id).meta = JUNK;

        await expectListed({
          confirmed: { ...unreadableForRemoval, unset: ["landed_outside_trusted"] },
          confirmed_private: "left out",
          trashed: "left out",
          unnamed_private: "left out",
          removed: "left out",
          opens: { is: { path: "work/x" }, unset: ["unreadable"] },
          decodes_again: { is: { path: "work/x" }, unset: ["unreadable"] },
        });

        rowOf(mine.note_id).meta = real;
        await expectListed({ [mine.note_id]: { is: { path: "work/a" }, unset: ["unreadable"] } });
        key.fill(0);
      });

      it("takes no change but Remove, and nothing is written over it", async () => {
        const key = await contentKey();
        const change = {
          keep: (id: string) => transport.notes.keep(id),
          rename: (id: string) => transport.notes.updateMetadata(id, { path: "work/y" }),
          details: (id: string) =>
            transport.notes.updateMetadata(id, { frontmatter: { secret: "new private detail" } }),
          accept: (id: string) =>
            transport.proposals.accept({
              proposal: editProposal(id, "x", key),
              body: "x",
            } as never),
        };
        const every = ["keep", "rename", "details", "accept"] as const;
        const notes: ReadonlyArray<[Row, ReadonlyArray<keyof typeof change>]> = [
          [await undecodable("note_undecodable", { path: "work/x" }), every],
          [await unopenable("note_unopenable"), every],
          [newerFormat("note_newer", key), ["details"]],
        ];
        await transport.notes.list();
        const keys = acceptEverything();

        for (const [row, refused] of notes) {
          const id = row.note_id;
          const was = { meta: row.meta, seal_key: row.seal_key, access: row.access };
          for (const what of refused) {
            await expect(change[what](id), `${what} ${id}`).rejects.toThrow(/could not be opened/);
          }
          expect(row, id).toMatchObject(was);

          await transport.notes.delete(id);
          expect(row, id).toMatchObject({ seal_key: was.seal_key, access: was.access });
          expect(row.deleted_at, id).not.toBeNull();
        }
        expect(server.notes.get("note_unopenable")?.level_confirmed).toBe(false);
        expect(keys).toEqual([]);
        key.fill(0);
      });

      it("names a key that counts for nothing: not the floor, not a seal", async () => {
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

      // The last column lists the notes before the revoke, so the page has seen the note.
      it.each<[string, (id: string) => Promise<unknown>, boolean]>([
        ["a bridge note that will not decode", (id) => undecodable(id, { path: "work/x" }), true],
        ["a bridge note that will not open", (id) => unopenable(id), false],
        [
          "a shared note no bridge filed that will not open",
          async (id) => {
            (await undecodable(id, { path: "work/x" }, "row")).meta = JUNK;
          },
          true,
        ],
      ])("stops a rotation while %s is live, and the rotation lands once it is removed", async (_, plant, listFirst) => {
        const note = await sharedNote();
        const victim = await approve(0xa6, "breq_planter");
        await plant("note_planted");
        if (listFirst) await transport.notes.list();

        await expect(transport.bridges.revoke(victim.bridge_id)).rejects.toThrow(
          /A note could not be opened to move it to the new key\. Remove it in the review queue/,
        );
        expect(server.sharedKeyVersion()).toBe(1);
        await expect(
          transport.notes.createNote({ body: "shared", path: "work/refused" }),
        ).rejects.toThrow(/could not be opened to move it/);

        await transport.notes.list();
        await transport.notes.delete("note_planted");
        const shared = await transport.notes.createNote({ body: "shared", path: "work/b" });

        expect(server.sharedKeyVersion()).toBe(2);
        expect(server.notes.get(shared.note_id)?.seal_key).toBe(2);
        expect(server.notes.get(note.note_id)?.seal_key).toBe(2);
        expect(server.notes.get("note_planted")?.deleted_at).not.toBeNull();
      });

      it("does not stop other changes, and nothing is written over it", async () => {
        const mine = await transport.notes.createNote({ body: "mine", path: "work/a" });
        const planted = await undecodable("note_planted", { path: "work/x" });
        const sealed = planted.meta;
        await transport.notes.list();

        await transport.folders.settings.set("work", "shared");
        await transport.notes.updateMetadata(mine.note_id, { path: "work/b" });
        await transport.folders.settings.set("work", null);
        await transport.notes.list();

        expect(rowOf(mine.note_id)).toMatchObject({ access: "private", seal_key: 0 });
        expect(planted).toMatchObject({
          access: "shared",
          seal_key: 1,
          meta: sealed,
          level_confirmed: false,
        });
      });
    });

    describe("a head that would not open when its folder was un-shared", () => {
      /** A note un-shared with a junk head, so it is held on key 1. */
      async function quarantined() {
        const bad = await transport.notes.createNote({ body: "bad", path: "work/b" });
        await transport.folders.settings.set("work", "shared");
        const sharedRules = server.docs.get("access_rules");
        const row = rowOf(bad.note_id);
        const junkHead = junkHeadOf(bad.note_id);
        await transport.folders.settings.set("work", null);
        junkHead(false);
        const read = await transport.notes.readBody(bad.note_id, { fresh: true });
        const save = () =>
          transport.notes.patchBody(bad.note_id, {
            body: "typed after the un-share",
            opCount: read.opCount + 1,
            previousSnapshotId: read.snapshotId,
          });
        // A read that opens the head does not lift it.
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
        return { row, save, replayRules, junkHead };
      }
      type Held = Awaited<ReturnType<typeof quarantined>>;

      /** A note under a shared folder, held when a private rule on its own folder met a junk head. */
      async function heldUnderSharedParent() {
        const note = await transport.notes.createNote({ body: "bad", path: "team/in/b" });
        await transport.folders.settings.set("team", "shared");
        const row = rowOf(note.note_id);
        const junkHead = junkHeadOf(note.note_id);
        await transport.folders.settings.set("team/in", "private");
        junkHead(false);
        expect(row.seal_key).toBe(1);
        return row;
      }

      /** Another device takes the note back: its row is healthy, on key 0. */
      async function takenBack(row: Row, { thenList = true } = {}) {
        const other = await unlocked();
        await other.notes.list();
        await vi.waitFor(() => expect(row.seal_key).toBe(0));
        other.lock();
        if (thenList) await transport.notes.list();
      }

      const failBatches = () =>
        around(async (method, path, _body, send) =>
          method === "POST" && path.endsWith("/notes/batch")
            ? json(500, { code: "server_error", message: "no" })
            : send(),
        );
      /** Rules that will not open stop a list's access check, which would
       *  otherwise hold the note again and hide what a listing did. */
      const noAccessCheck = () =>
        around(async (method, path, _body, send) => {
          const res = await send();
          if (method !== "GET" || !path.endsWith("/vault-docs")) return res;
          const docs = (await res.json()) as Array<{ name: string; payload: string }>;
          return json(
            200,
            docs.map((d) => (d.name === "access_rules" ? { ...d, payload: JUNK } : d)),
          );
        });

      /** The row as it was on the content key (and private, unless told), while `during` runs. */
      async function onKeyZeroDuring(
        q: Held,
        during: () => Promise<unknown>,
        { access = true } = {},
      ) {
        const key = await contentKey();
        const was = { meta: q.row.meta, seal_key: q.row.seal_key, access: q.row.access };
        q.row.meta = sealedMeta(
          q.row.note_id,
          { v: 1, path: "work/b", frontmatter: {}, structure: null },
          key,
        );
        q.row.seal_key = 0;
        if (access) q.row.access = "private";
        await during();
        Object.assign(q.row, was);
        key.fill(0);
      }

      it("is left on its shared key while the rest of its folder un-shares and moves, and only Remove applies to it", async () => {
        const key = await contentKey();
        const mine = await transport.notes.createNote({ body: "mine", path: "work/a" });
        const bad = await transport.notes.createNote({ body: "bad", path: "work/b" });
        await transport.folders.settings.set("work", "shared");
        const row = rowOf(bad.note_id);
        row.snapshot = { ...row.snapshot, payload: JUNK };

        await transport.folders.settings.set("work", null);

        expect(rowOf(mine.note_id)).toMatchObject({ access: "private", seal_key: 0 });
        expect(row).toMatchObject({ access: "shared", seal_key: 1 });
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
        const meta = row.meta;
        await transport.folders.dirs.move("work", "home");
        const after = await transport.notes.list();
        expect(after.find((n) => n.note_id === mine.note_id)?.path).toBe("home/a");
        expect(row.meta).toBe(meta);
        expect(after.find((n) => n.note_id === bad.note_id)).toMatchObject({
          path: "work/b",
          unreadable: true,
        });
        // Nothing new under the shared key, and Remove is the way out.
        await expect(
          transport.notes.patchBody(bad.note_id, {
            body: "typed",
            opCount: 1,
            previousSnapshotId: row.snapshot.snapshot_id,
          }),
        ).rejects.toThrow(/could not be opened/);
        await transport.notes.delete(bad.note_id);
        expect(row.deleted_at).not.toBeNull();
      });

      /** What a row does to a held note, and how it then tries to save (`q.save` unless told). */
      type Lift = (
        q: Held,
      ) => Promise<
        { readonly attempt?: () => Promise<unknown>; readonly after?: () => void } | undefined
      >;
      it.each<[string, Lift, (() => Promise<unknown>)?]>([
        [
          "a later read of the head that opens",
          async (q) => {
            const head = q.row.snapshot.snapshot_id;
            q.junkHead(true);
            return { after: () => expect(q.row.snapshot.snapshot_id).toBe(head) };
          },
        ],
        [
          "a take-back answered 200 and never applied",
          async (q) => {
            around(async (method, path, body, send) =>
              method === "POST" && path.endsWith("/notes/batch")
                ? json(200, {
                    notes: (
                      body?.notes as Array<{ note_id: string; expected_version: number }>
                    ).map((n) => ({ note_id: n.note_id, meta_version: n.expected_version + 1 })),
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
            return {
              attempt: () => typeInto(transport, q.row.note_id, "typed after the take-back"),
            };
          },
        ],
        [
          "metadata that stops opening under a bridge's name, then comes back",
          async (q) => {
            q.junkHead(true);
            noAccessCheck();
            const { meta } = q.row;
            Object.assign(q.row, {
              meta: JUNK,
              origin: { pairing_id: "pair_bridge" },
              level_confirmed: false,
            });
            await transport.notes.list();
            await quiet();
            Object.assign(q.row, { meta, origin: undefined, level_confirmed: true });
            await transport.notes.list();
            await quiet();
          },
        ],
        [
          "a re-seal that opens the head, in a batch that does not land",
          async (q) => {
            failBatches();
            await transport.notes.list();
            await quiet();
            return { after: () => expect(q.row.snapshot.seal_key).toBe(1) };
          },
        ],
        [
          "the person's rule change, in a batch that does not land",
          async (q) => {
            q.junkHead(true);
            failBatches();
            await expect(transport.folders.settings.set("work", "shared")).rejects.toMatchObject({
              status: 500,
            });
          },
        ],
        [
          "a rule change elsewhere, with the row listed on key 0 meanwhile",
          async (q) => {
            q.junkHead(true);
            await onKeyZeroDuring(q, () => transport.folders.settings.set("other", "shared"));
            noAccessCheck();
            await transport.notes.list();
          },
        ],
        [
          "a folder move, with the row listed on key 0 meanwhile",
          async (q) => {
            q.junkHead(true);
            await onKeyZeroDuring(q, () => transport.folders.dirs.move("somewhere", "elsewhere"));
            noAccessCheck();
            await transport.notes.list();
          },
          () => transport.folders.dirs.create("somewhere"),
        ],
        [
          "a set to private, with the row listed on key 0 meanwhile",
          async (q) => {
            q.junkHead(true);
            await onKeyZeroDuring(q, () => transport.folders.settings.set("work", "private"));
            noAccessCheck();
            await transport.notes.list();
          },
        ],
        [
          "one listing of the row as it was on the content key",
          async (q) => {
            q.junkHead(true);
            noAccessCheck();
            await onKeyZeroDuring(q, () => transport.notes.list(), { access: false });
            await transport.notes.list();
          },
        ],
        [
          "a rule change elsewhere, with the rules served as they were",
          async (q) => {
            q.junkHead(true);
            const stop = q.replayRules();
            await transport.folders.settings.set("other", "shared");
            stop();
            noAccessCheck();
            await transport.notes.list();
          },
        ],
        [
          "a folder move that leaves the note out of its batch",
          async (q) => {
            q.junkHead(true);
            const stop = q.replayRules();
            await transport.folders.dirs.move("work", "place");
            stop();
            noAccessCheck();
            await transport.notes.list();
          },
          () => transport.folders.dirs.create("work"),
        ],
        [
          "a rotation that moves it from one shared key to the next",
          async (q) => {
            q.replayRules();
            const bridge = server.bridges.find((b) => b.public_key === bridgeKey(0x31).b64);
            await transport.bridges.revoke(bridge?.bridge_id as string);
            expect(q.row.seal_key).toBe(2);
          },
          async () => {
            await approve(0x31, "breq_other");
            await approve(0x32, "breq_stays");
          },
        ],
        [
          "metadata that will not decode, then the real row",
          async (q) => {
            const key = await contentKey();
            q.junkHead(true);
            noAccessCheck();
            const real = q.row.meta;
            q.row.meta = sealedMeta(q.row.note_id, { v: 99 }, sharedKeyFor(key, 1));
            key.fill(0);
            await transport.notes.list();
            q.row.meta = real;
            await transport.notes.list();
          },
        ],
        [
          "one listing of the row with no metadata",
          async (q) => {
            q.junkHead(true);
            noAccessCheck();
            const meta = q.row.meta;
            q.row.meta = null;
            await transport.notes.list();
            q.row.meta = meta;
            await transport.notes.list();
          },
        ],
      ])("keeps refusing saves after %s", async (_, lift, before) => {
        await before?.();
        const q = await quarantined();
        const step = await lift(q);

        await expect((step?.attempt ?? q.save)()).rejects.toThrow(/could not be opened/);
        step?.after?.();
      });

      it("keeps refusing saves when its metadata stops decoding while the take-back's head fetch is out", async () => {
        const key = await contentKey();
        const bad = await transport.notes.createNote({ body: "bad", path: "work/b" });
        await transport.folders.settings.set("work", "shared");
        const row = rowOf(bad.note_id);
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
          return json(200, { ...(await (await send()).json()), ciphertext: JUNK });
        });
        const unsharing = transport.folders.settings.set("work", null);
        await vi.waitFor(() => expect(reached).toBe(true));
        noAccessCheck();
        row.meta = sealedMeta(bad.note_id, { v: 99 }, sharedKeyFor(key, 1));
        key.fill(0);
        await transport.notes.list();
        release();
        await unsharing;
        hold = false;
        row.meta = real;
        await transport.notes.list();

        await expect(typeInto(transport, bad.note_id, "typed after the un-share")).rejects.toThrow(
          /could not be opened/,
        );
      });

      it("refuses a rename that would also re-seal it to another shared key", async () => {
        const q = await quarantined();
        const replayedRow = structuredClone(q.row);
        await rotateOnce([0xd1, 0xd2]);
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
        const paths = batchedFor(sent, q.row.note_id)
          .filter((n) => typeof n.meta === "string")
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

      type HoldPrivate = {
        readonly held: () => Promise<Row>;
        readonly act: (row: Row) => Promise<unknown>;
        readonly check?: (row: Row) => Promise<void>;
      };
      /** Held, then taken back to key 0 by another device. */
      const heldThenTakenBack = async () => {
        const { row } = await quarantined();
        await takenBack(row);
        return row;
      };
      const shareTeamAndMoveIn = async (row: Row) => {
        await transport.folders.settings.set("team", "shared");
        await transport.notes.updateMetadata(row.note_id, { path: "team/b" });
      };
      it.each<[string, HoldPrivate]>([
        [
          "the person's move into a shared folder",
          {
            held: heldThenTakenBack,
            act: shareTeamAndMoveIn,
            check: async () => {
              expect(await transport.folders.settings.list()).toContainEqual(
                expect.objectContaining({ folder_path: "team/b", access: "private", kind: "file" }),
              );
            },
          },
        ],
        [
          "the person's move into a shared folder, after this tab's own take-back",
          {
            held: async () => {
              const { row } = await quarantined();
              await transport.notes.list();
              await vi.waitFor(() => expect(row.seal_key).toBe(0));
              return row;
            },
            act: shareTeamAndMoveIn,
          },
        ],
        [
          "a folder move into a shared folder, which takes it along",
          {
            held: async () => {
              const { row } = await quarantined();
              await transport.notes.createNote({ body: "mine", path: "work/c" });
              await takenBack(row);
              return row;
            },
            act: async () => {
              await transport.folders.settings.set("team", "shared");
              await transport.folders.dirs.move("work", "team/work");
            },
            check: async (row) => {
              const after = await transport.notes.list();
              const other = after.find((n) => n.path === "team/work/c");
              expect(other).toBeDefined();
              expect(server.notes.get(other?.note_id as string)?.seal_key).toBe(0);
              expect(after.find((n) => n.note_id === row.note_id)?.path).toBe("team/work/b");
            },
          },
        ],
        [
          "a Restore into a shared folder",
          {
            held: heldThenTakenBack,
            act: async (row) => {
              await transport.notes.delete(row.note_id);
              await transport.folders.settings.set("work", "shared");
              await transport.notes.restore(row.note_id);
            },
            check: async (row) => expect(row.deleted_at).toBeNull(),
          },
        ],
        [
          "a rule taken off that lets a shared parent's rule decide",
          {
            held: async () => {
              const row = await heldUnderSharedParent();
              await takenBack(row);
              return row;
            },
            act: () => transport.folders.settings.set("team/in", null),
          },
        ],
        [
          "a rule taken off that lets a shared parent's rule decide, after a lock",
          {
            held: async () => {
              const row = await heldUnderSharedParent();
              await takenBack(row, { thenList: false });
              transport.lock();
              await transport.unlock(SECRET);
              await transport.notes.list();
              return row;
            },
            act: () => transport.folders.settings.set("team/in", null),
          },
        ],
      ])("a held note stays private on key 0 through %s, and stays healthy", async (_, c) => {
        const row = await c.held();
        await expectListedReadable(row.note_id);

        await c.act(row);

        expect(row).toMatchObject({ seal_key: 0, access: "private" });
        await c.check?.(row);
        await typeInto(transport, row.note_id, "typed");
        expect(row.snapshot.seal_key).toBe(0);
        await expectListedReadable(row.note_id);
      });

      it.each<[string, (q: Held) => Promise<void>]>([
        ["after another device took it back to key 0", (q) => takenBack(q.row)],
        [
          "while it is still held on the shared key",
          async (q) => {
            q.junkHead(true);
            await transport.notes.list();
            expect(q.row.access).toBe("shared");
          },
        ],
      ])("the person's own rule on its folder shares it again %s, and saves go on", async (_, state) => {
        const q = await quarantined();
        await state(q);

        await transport.folders.settings.set("work", "shared");
        // A head still junk when it was shared opens from here on.
        q.junkHead(false);

        expect(q.row).toMatchObject({ seal_key: 1, access: "shared" });
        await expectListedReadable(q.row.note_id);
        await typeInto(transport, q.row.note_id, "typed");
        expect(q.row.snapshot.seal_key).toBe(1);
      });

      type Restore = { row: Row; restore: () => Promise<unknown>; others?: string[] };
      it.each<[string, () => Promise<Restore>]>([
        [
          "a Restore of the note itself, shared on an older key",
          async () => {
            await transport.folders.settings.set("work", "shared");
            const note = await transport.notes.createNote({ body: "x", path: "work/a" });
            const victim = await approve(0xa7, "breq_old");
            await transport.notes.delete(note.note_id);
            await transport.bridges.revoke(victim.bridge_id);
            const row = rowOf(note.note_id);
            expect(row.seal_key).toBe(1);
            row.snapshot = { ...row.snapshot, payload: JUNK };
            return { row, restore: () => transport.notes.restore(note.note_id) };
          },
        ],
        [
          "a folder Restore, which brings back the others",
          async () => {
            const q = await quarantined();
            const other = await transport.notes.createNote({ body: "mine", path: "work/c" });
            await transport.folders.dirs.delete("work");
            q.junkHead(true);
            return {
              row: q.row,
              restore: () => transport.folders.dirs.restore("work"),
              others: [other.note_id],
            };
          },
        ],
      ])("%s leaves a note whose head will not open in the trash", async (_, arrange) => {
        const { row, restore, others } = await arrange();
        const sent = server.calls.length;

        if (others) {
          await restore();
          for (const id of others) expect(server.notes.get(id)?.deleted_at).toBeNull();
        } else {
          await expect(restore()).rejects.toThrow(/could not be opened, so it stays in the trash/);
          expect(sentSince(sent, "POST").filter((c) => c.path.endsWith("/notes/batch"))).toEqual(
            [],
          );
        }
        expect(row.deleted_at).not.toBeNull();
      });

      it("Restore of a held note waits in the trash until its head opens, then lands private on key 0, as a note already on key 0 does", async () => {
        const q = await quarantined();
        await transport.notes.delete(q.row.note_id);
        q.junkHead(true);
        const sent = server.calls.length;
        await expect(transport.notes.restore(q.row.note_id)).rejects.toThrow(
          /could not be opened, so it stays in the trash/,
        );
        expect(sentSince(sent, "POST").filter((c) => c.path.endsWith("/notes/batch"))).toEqual([]);
        expect(q.row.deleted_at).not.toBeNull();
        q.junkHead(false);
        await transport.notes.restore(q.row.note_id);
        expect(q.row).toMatchObject({ deleted_at: null, access: "private", seal_key: 0 });

        const listedFirst = await transport.notes.createNote({ body: "x", path: "work/a" });
        const notListed = await transport.notes.createNote({ body: "x", path: "work/c" });
        await transport.notes.delete(listedFirst.note_id);
        await transport.notes.delete(notListed.note_id);
        await transport.folders.settings.set("work", "shared");
        const keyZero = [rowOf(listedFirst.note_id), rowOf(notListed.note_id)];
        for (const row of keyZero) {
          // In the trash it keeps its level, whatever its folder does meanwhile.
          expect(row).toMatchObject({ access: "private", seal_key: 0 });
          row.snapshot = { ...row.snapshot, payload: JUNK };
        }

        await transport.notes.restore(notListed.note_id);
        await transport.notes.list();
        await transport.notes.restore(listedFirst.note_id);

        for (const row of keyZero) {
          expect(row).toMatchObject({ deleted_at: null, access: "private", seal_key: 0 });
        }
      });
    });
  });

  describe("an accept is sealed for agents only where this device vouches for the note's place", () => {
    it("an accept the rules do not vouch for says how to recover, and opening the note lands it", async () => {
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
        message:
          "This note's sharing changed in another tab or device. Open it again, then accept.",
      });

      await transport.notes.readBody(note.note_id, { fresh: true, opened: true });
      await transport.proposals.accept(item);
      expect(server.notes.get(note.note_id)?.snapshot.seal_key).toBe(1);
      key.fill(0);
    });

    /** Rules from before work/ was shared, swapped in and out of the server. */
    type RulesReplay = { readonly replay: () => void; readonly restore: () => void };

    /** Written at work/a while work/ was private, shared with work/, then moved to the
     *  private own/a, all here. The server then serves the first row (key 0, work/a)
     *  and the shared one: every ciphertext is one this device wrote. */
    async function replayed(editMeanwhile = false, rules?: RulesReplay): Promise<string> {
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

    /** The served rules from before work/ was shared, for a replay of them. */
    async function oldRulesReplay(): Promise<RulesReplay> {
      await transport.folders.settings.set("misc", "shared");
      const oldRules = structuredClone(server.docs.get("access_rules"));
      let honest = oldRules;
      return {
        replay: () => {
          honest = structuredClone(server.docs.get("access_rules"));
          if (oldRules) server.docs.set("access_rules", oldRules);
        },
        restore: () => {
          if (honest) server.docs.set("access_rules", honest);
        },
      };
    }

    /** Made under replayed rules that kept work/ private; a bridge's row then names key 1. */
    async function createdUnderReplayedRules(key: Uint8Array): Promise<string> {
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
      return made.note_id;
    }

    it("a replayed private row does not vouch for sealing new details under the shared key", async () => {
      const id = await replayed();
      const before = server.notes.get(id)?.meta;
      await transport.notes
        .updateMetadata(id, { frontmatter: { private: "my new detail" } })
        .catch(() => undefined);
      expect(server.notes.get(id)?.meta).toBe(before);
    });

    it.each<[string, (key: Uint8Array) => Promise<string>]>([
      ["the server replays a private row this device wrote", () => replayed()],
      ["the person edits its details while the replayed place is served", () => replayed(true)],
      [
        "that edit lands while the server replays the rules too",
        async () => replayed(true, await oldRulesReplay()),
      ],
      [
        "it was made under replayed rules and a bridge's row then names a shared key",
        (key) => createdUnderReplayedRules(key),
      ],
    ])("what the reviewer typed is not sealed under the shared key when %s", async (_when, arrange) => {
      const key = await contentKey();
      const id = await arrange(key);
      const keys = acceptEverything();
      const item = { proposal: editProposal(id, "edit", key), body: "edit" } as never;

      await transport.proposals.accept(item, { body: "my private edit" }).catch(() => undefined);

      expect(keys.filter((k) => k > 0)).toEqual([]);
      key.fill(0);
    });
  });

  describe("a server that reports a shared key this page cannot trust", () => {
    it("behind this page: sharing writes refuse with nothing sent, and private work runs", async () => {
      const mine = await transport.notes.createNote({ body: "mine", path: "home/p" });
      const filed = await sharedNote();
      await rotateOnce([0xa6, 0xa7]);
      server.markBridgeCreated(filed.note_id);
      await transport.notes.list();
      const read = await transport.notes.readBody(mine.note_id);
      server.setSharedKeyVersion(1);
      const older = /older shared key/;
      const sent = server.calls.length;

      // Keeping a bridge's note on its shared row says why, with nothing sent.
      await expect(transport.notes.keep(filed.note_id)).rejects.toThrow(older);
      expect(sentSince(sent, "POST").filter((c) => c.path.endsWith("/batch"))).toEqual([]);
      expect(server.notes.get(filed.note_id)?.level_confirmed).toBe(false);
      await expect(transport.notes.createNote({ body: "n", path: "work/n" })).rejects.toThrow(
        older,
      );
      await expect(transport.folders.settings.set("more", "shared")).rejects.toThrow(older);
      expect(await transport.folders.dirs.list()).toEqual([]);

      // Only shared writes wait: private work goes on.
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

    it("not a number: moves nothing, and later reads work", async () => {
      const note = await sharedNote();
      await transport.notes.list();
      let junk = true;
      around(async (_method, path, _body, send) => {
        const res = await send();
        if (!junk || !path.endsWith("/account")) return res;
        return json(200, { ...(await res.json()), shared_key_version: "junk" });
      });
      await expect(transport.folders.settings.set("more", "shared")).rejects.toThrow(
        /older shared/,
      );
      junk = false;

      await transport.notes.updateMetadata(note.note_id, { frontmatter: { a: "b" } });
      const other = await transport.notes.createNote({ body: "y", path: "work/b" });

      expect(server.notes.get(note.note_id)?.seal_key).toBe(1);
      expect(server.notes.get(other.note_id)?.seal_key).toBe(1);
    });
  });

  describe("a sharing write that never gets an answer", () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    /**
     * Disconnects `bridgeId` with its DELETE hung past the deadline. With `failBatches`,
     * every batch sent while it hangs fails too, so the pin cannot be put back.
     */
    async function hungRevoke(
      bridgeId: string,
      { failBatches = false, refusal = /Disconnect it again/ as RegExp | null } = {},
    ) {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const hung = hang((method, path) => method === "DELETE" && path.includes("/bridges/"));
      let fail = failBatches;
      if (failBatches)
        around(async (method, path, _body, send) =>
          fail && method === "POST" && path.endsWith("/notes/batch") && hung.length === 1
            ? json(500, { code: "server_error", message: "no" })
            : send(),
        );
      const revoking = transport.bridges.revoke(bridgeId);
      const failed = refusal
        ? expect(revoking).rejects.toThrow(refusal)
        : expect(revoking).rejects.toThrow();
      await vi.waitFor(() => expect(hung).toHaveLength(1));
      await vi.advanceTimersByTimeAsync(LOCKED_WRITE_TIMEOUT_MS);
      await failed;
      vi.useRealTimers();
      fail = false;
    }

    /** A shared note at work/a, read here, and one bridge approved for it. */
    async function sharedNoteAndBridge(fill: number) {
      await transport.folders.settings.set("work", "shared");
      const note = await transport.notes.createNote({ body: "x", path: "work/a" });
      const bridge = await approve(fill, `breq_${fill.toString(16)}`);
      const read = await transport.notes.readBody(note.note_id);
      const save = () =>
        transport.notes.patchBody(note.note_id, {
          body: "typed",
          opCount: read.opCount + 1,
          previousSnapshotId: read.snapshotId,
        });
      const bridgeRow = () => server.bridges.find((b) => b.bridge_id === bridge.bridge_id);
      return { note, bridge, save, bridgeRow };
    }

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

    it("a slow answer to every head stops the write within its budget, and the next one lands", async () => {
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
      // Counting event-loop turns instead failed on a busy machine.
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

    it.each<[string, number | "no answer"]>([
      ["no answer at all", "no answer"],
      ["a gateway's 502 after it landed", 502],
      ["a gateway's 503 after it landed", 503],
      ["a gateway's 504 after it landed", 504],
    ])("a new note's accept answered with %s keeps the note: it may have landed", async (_when, answer) => {
      const key = await contentKey();
      const proposal = {
        ...editProposal("", "B", key),
        target_note_id: null,
        path: "in/x",
      } as unknown as Proposal;
      const accept = () => transport.proposals.accept({ proposal, body: "B" } as never);
      const isAccept = (method: string, path: string) =>
        method === "POST" && path.endsWith("/prop_1/accept");

      if (answer === "no answer") {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const hung = hang(isAccept);
        const failed = expect(accept()).rejects.toBeInstanceOf(RequestTimeoutError);
        await vi.waitFor(() => expect(hung).toHaveLength(1));
        await vi.advanceTimersByTimeAsync(LOCKED_WRITE_TIMEOUT_MS);
        await failed;
      } else {
        let landed = false;
        around(async (method, path, _body, send) => {
          if (!isAccept(method, path)) return send();
          landed = (await send()).ok;
          // A proxy's page, not the server's answer.
          return new Response("<html>Gateway Timeout</html>", { status: answer });
        });
        await expect(accept()).rejects.toMatchObject({ status: answer });
        expect(landed).toBe(true);
      }

      expect(server.notes.size).toBe(1);
      key.fill(0);
    });

    it.each<[string, boolean]>([
      ["its pin is put back", false],
      ["its pin cannot be put back", true],
    ])("a Disconnect that hangs stays pending, refuses shared writes and wraps nothing until it is sent again (%s)", async (_how, failBatches) => {
      const { note, bridge, save, bridgeRow } = await sharedNoteAndBridge(0x52);

      await hungRevoke(bridge.bridge_id, { failBatches });

      expect(server.docs.has("bridges")).toBe(true);
      expect(await pinned()).toEqual([]);
      await expect(transport.folders.settings.set("more", "shared")).rejects.toThrow(
        /Disconnect it again/,
      );
      await expect(save()).rejects.toThrow(/Disconnect it again/);
      expect(server.notes.get(note.note_id)?.seal_key).toBe(1);
      expect(server.sharedKeyVersion()).toBe(1);
      expect(bridgeRow()?.shared_key_version).toBe(1);

      // A second try that hangs too stays pending, and the key still gets no wrap.
      await hungRevoke(bridge.bridge_id);
      await expect(transport.notes.createNote({ body: "y", path: "work/b" })).rejects.toThrow(
        /Disconnect it again/,
      );
      expect(server.notes.get(note.note_id)?.seal_key).toBe(1);
      expect(bridgeRow()?.shared_key_version).toBe(1);

      // Disconnecting again cures it.
      await transport.bridges.revoke(bridge.bridge_id);
      expect(server.notes.get(note.note_id)?.seal_key).toBe(2);
      await typeInto(transport, note.note_id, "typed");
      expect(server.notes.get(note.note_id)?.snapshot.seal_key).toBe(2);
    });

    it("a Disconnect that hangs and lands after all: nothing new goes under the key the bridge holds", async () => {
      const { note, bridge, save, bridgeRow } = await sharedNoteAndBridge(0x41);
      await hungRevoke(bridge.bridge_id);
      const row = bridgeRow();
      if (!row) throw new Error("bridge missing");
      row.revoked_at = "2026-11-03T00:00:00Z";

      // The rotation it owes moves the head, so this save may conflict; what
      // matters is that nothing new is under key 1.
      await save().catch(() => undefined);

      expect(server.notes.get(note.note_id)?.snapshot.seal_key).toBe(2);
      expect(row.shared_key_version).toBe(1);
    });

    it("after a hung Disconnect, a key this page never pinned gets its message once the disconnect is settled", async () => {
      const { bridge, save } = await sharedNoteAndBridge(0x52);
      await hungRevoke(bridge.bridge_id);
      server.injectBridge(bridgeKey(0x53).b64);
      await expect(save()).rejects.toThrow(/Disconnect it again/);

      await expect(transport.bridges.revoke(bridge.bridge_id)).rejects.toThrow(/did not approve/);

      expect(server.bridges.find((b) => b.bridge_id === "pair_injected")?.wrapped).toBe("");
    });

    /** Fails every bridge DELETE with a 500. */
    async function failedRevoke(bridgeId: string) {
      around(async (method, path, _body, send) =>
        method === "DELETE" && path.includes("/bridges/")
          ? json(500, { code: "server_error", message: "no" })
          : send(),
      );
      await expect(transport.bridges.revoke(bridgeId)).rejects.toThrow();
    }

    it.each<[string, "hangs" | "fails", "stranger" | "swapped"]>([
      ["a stranger's row whose Disconnect hangs", "hangs", "stranger"],
      ["a stranger's row whose Disconnect fails", "fails", "stranger"],
      ["a real bridge's row with its key swapped, whose Disconnect fails", "fails", "swapped"],
    ])("%s: its key is never pinned or wrapped for", async (_row, disconnect, whose) => {
      await transport.folders.settings.set("work", "shared");
      const note = await transport.notes.createNote({ body: "x", path: "work/a" });
      if (whose === "swapped") await approve(0x57, "breq_swapped");
      let bridgeId = "pair_injected";
      let listed = bridgeKey(0x56).b64;
      if (whose === "stranger") {
        server.injectBridge(listed);
      } else {
        // The bridge approved above, listed by the server under another key.
        const row = server.bridges.find((b) => b.public_key === bridgeKey(0x57).b64);
        if (!row) throw new Error("no bridge row");
        bridgeId = row.bridge_id;
        listed = bridgeKey(0x58).b64;
        row.public_key = listed;
      }
      const row = server.bridges.find((b) => b.bridge_id === bridgeId);
      const wrappedBefore = row?.wrapped;

      if (disconnect === "hangs") await hungRevoke(bridgeId, { failBatches: true, refusal: null });
      else await failedRevoke(bridgeId);

      // Still listed, so the disconnect stays pending and nothing is sent.
      if (whose === "stranger") {
        await expect(typeInto(transport, note.note_id, "typed")).rejects.toThrow();
        await expect(transport.notes.createNote({ body: "y", path: "work/b" })).rejects.toThrow(
          /Disconnect it again/,
        );
        expect(wrappedBefore).toBe("");
      } else {
        await transport.notes.createNote({ body: "y", path: "work/b" }).catch(() => undefined);
      }
      expect(server.sharedKeyVersion()).toBe(1);
      expect(row?.wrapped).toBe(wrappedBefore);
      expect(await pinned()).not.toContain(listed);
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
      await quiet();

      expect(settled).toBe(false);
      release();
      await trash;
    });
  });

  describe("a new note's accept with no answer, tried again", () => {
    type Item = never;

    afterEach(() => {
      vi.useRealTimers();
    });

    /** A pending proposal for a new note at in/x with the text "B". */
    async function newNoteItem(): Promise<Item> {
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

    /** An accept of `item` whose POST never answers, so it fails at the write deadline. */
    async function hungAcceptOf(item: Item, opts?: never, during: () => void = () => {}) {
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

    /** A first try with no answer: it leaves the note it made, kept for the retry. */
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

    /** As the real server answers once the first try landed, unless two accepts race (409). */
    const notPending = (status = 400, details?: Record<string, unknown>) =>
      around(async (method, path, _body, send) =>
        method === "POST" && path.endsWith("/accept")
          ? json(status, {
              code: status === 400 ? "invalid_input" : "conflict",
              message: "no",
              ...(details ? { details } : {}),
            })
          : send(),
      );
    const SETTLED = { already_settled: true };

    /** Every request but a GET sent from here on. */
    function writes() {
      const sent: string[] = [];
      around(async (method, path, _body, send) => {
        if (method !== "GET") sent.push(`${method} ${path.replace(/^.*\/api\/v1/, "")}`);
        return send();
      });
      return sent;
    }

    const besidesTheAccept = (sent: string[]) => sent.filter((w) => !w.endsWith("/accept"));

    /** The note listings this page asks for from here on. */
    function listings() {
      const sent: string[] = [];
      around(async (method, path, _body, send) => {
        if (method === "GET" && path.endsWith("/account/notes")) sent.push(path);
        return send();
      });
      return sent;
    }

    /** Leaves `id` out of every listing while `hidden()` holds. */
    function hideFromListings(id: string, hidden: () => boolean = () => true) {
      around(async (method, path, _body, send) => {
        const res = await send();
        if (!hidden() || method !== "GET" || !path.endsWith("/account/notes")) return res;
        const rows = (await res.json()) as Array<{ note_id: string }>;
        return json(
          200,
          rows.filter((r) => r.note_id !== id),
        );
      });
    }

    /** A note kept from an accept with no answer, in a shared folder, now
     *  quarantined: its head would not open when it was un-shared. */
    async function quarantinedKept() {
      await transport.folders.settings.set("in", "shared");
      const item = await hungAccept();
      const kept = theOnlyNote();
      const junkHead = junkHeadOf(kept);
      await transport.folders.settings.set("in", null);
      junkHead(false);
      expect(server.notes.get(kept)?.seal_key).toBe(1);
      return { item, kept };
    }

    const bodyOf = async (id: string) => (await transport.notes.readBody(id, { fresh: true })).body;

    function theOnlyNote(): string {
      const ids = [...server.notes.keys()];
      expect(ids).toHaveLength(1);
      return ids[0] as string;
    }

    /** An edit proposal accepted on the note, as the real server stores it. */
    async function acceptedEdit(noteId: string, body: string) {
      const key = await contentKey();
      server.acceptsFor(noteId);
      await transport.proposals.accept({
        proposal: editProposal(noteId, body, key),
        body,
      } as never);
    }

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

    /** Another device's edit to `id`, landing as the retry's `nth` read of its head goes
     *  out (`before`) or once it is answered (`after`). */
    function editOnRead(id: string, nth: number, text: string, when: "before" | "after") {
      let reads = 0;
      around(async (method, path, _body, send) => {
        if (method !== "GET" || !path.endsWith(`/notes/${id}`)) return send();
        reads++;
        if (when === "before" && reads === nth) await landEdit(id, text);
        const res = await send();
        if (when === "after" && reads === nth) await landEdit(id, text);
        return res;
      });
    }

    type Lands = {
      /** The first try(s); `kept` is the note they left, if any. */
      readonly first?: () => Promise<{ item: Item; kept?: string }>;
      readonly retry?: (item: Item) => Promise<string>;
      readonly opts?: Record<string, unknown>;
      readonly body?: string;
      readonly listed?: Record<string, unknown>;
      readonly check?: (id: string) => void;
    };
    const afterNoAnswer =
      (between: (kept: string) => Promise<unknown> = async () => {}) =>
      async () => {
        const item = await hungAccept();
        const kept = theOnlyNote();
        await between(kept);
        acceptsAnswered(200);
        return { item, kept };
      };

    it.each<[string, Lands]>([
      ["the note the first try kept", { first: afterNoAnswer(), body: "B" }],
      [
        "a note made again when the kept one was purged",
        {
          first: async () => {
            const item = await hungAccept();
            await transport.notes.purge(theOnlyNote());
            acceptsAnswered(200);
            return { item };
          },
          body: "B",
        },
      ],
      [
        "the kept note brought back from the trash",
        {
          first: afterNoAnswer((kept) => transport.notes.delete(kept)),
          check: (id) => expect(server.notes.get(id)?.deleted_at).toBeNull(),
        },
      ],
      [
        "the kept note after no answer twice, with a change between",
        {
          first: async () => {
            const item = await hungAccept();
            const kept = theOnlyNote();
            await hungAcceptOf(item, { body: "changed" } as never);
            acceptsAnswered(200);
            return { item, kept };
          },
        },
      ],
      [
        "the kept note after a retry answered with an error",
        {
          first: async () => {
            const item = await hungAccept();
            const kept = theOnlyNote();
            acceptsAnswered(500, 200);
            await expect(transport.proposals.accept(item)).rejects.toMatchObject({ status: 500 });
            return { item, kept };
          },
        },
      ],
      [
        "the kept note, from another tab's retry",
        {
          first: afterNoAnswer(),
          retry: async (item) => {
            const other = await unlocked();
            const id = await other.proposals.accept(item);
            other.lock();
            return id;
          },
        },
      ],
      [
        "the kept note, after a lock while the first try was out",
        {
          first: async () => {
            const item = await hungAccept(() => transport.lock());
            const kept = theOnlyNote();
            await transport.unlock(SECRET);
            acceptsAnswered(200);
            return { item, kept };
          },
        },
      ],
      [
        "the note a create whose answer was lost made",
        {
          first: async () => {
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
            return { item, kept: theOnlyNote() };
          },
        },
      ],
      [
        "the kept note, when a create refused for its id is followed by a listing naming it",
        {
          first: async () => {
            const item = await hungAccept();
            const kept = theOnlyNote();
            let hide = true;
            hideFromListings(kept, () => hide);
            around(async (method, path, _body, send) => {
              const res = await send();
              if (method === "POST" && path.endsWith("/notes")) hide = false;
              return res;
            });
            acceptsAnswered(200);
            return { item, kept };
          },
        },
      ],
      [
        "a note made again after a refused first try took its note back",
        {
          first: async () => {
            const item = await newNoteItem();
            acceptsAnswered(500, 200);
            await expect(transport.proposals.accept(item)).rejects.toMatchObject({ status: 500 });
            expect(server.notes.size).toBe(0);
            return { item };
          },
        },
      ],
      [
        "either head, when a create with no answer lands during the next try",
        {
          first: async () => {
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
            return { item };
          },
          opts: { body: "card text" },
          body: "card text",
        },
      ],
      [
        "the kept note, with the reviewer's path, text and frontmatter",
        {
          first: afterNoAnswer(),
          opts: {
            path: "reviewed/elsewhere",
            body: "the reviewer's text",
            frontmatter: { tag: "x" },
          },
          body: "the reviewer's text",
          listed: { path: "reviewed/elsewhere", frontmatter: { tag: "x" } },
        },
      ],
      [
        "the kept note, moved by the reviewer out of a shared folder and away from agents",
        {
          first: async () => {
            await transport.folders.settings.set("in", "shared");
            const item = await hungAccept();
            const kept = theOnlyNote();
            expect(server.notes.get(kept)?.seal_key).toBe(1);
            acceptsAnswered(200);
            return { item, kept };
          },
          opts: { path: "private/x" },
          check: (id) => {
            expect(server.notes.get(id)).toMatchObject({ access: "private", seal_key: 0 });
            expect(server.notes.get(id)?.snapshot.seal_key).toBe(0);
          },
        },
      ],
      [
        "the kept note re-sealed between the retry's two reads: its head moved, not its text",
        {
          first: afterNoAnswer(async (kept) => editOnRead(kept, 2, "B", "before")),
          opts: { body: "card text" },
          body: "card text",
        },
      ],
      [
        "the kept note, with a frontmatter change alone",
        {
          first: afterNoAnswer(),
          opts: { frontmatter: { only: "this" } },
          listed: { path: "in/x", frontmatter: { only: "this" } },
        },
      ],
      [
        "the kept note moved, keeping what else its metadata holds",
        {
          first: afterNoAnswer(async (kept) => {
            const row = server.notes.get(kept);
            if (!row) throw new Error("note missing");
            const key = await contentKey();
            row.meta = encryptEnvelope(
              new TextEncoder().encode(
                JSON.stringify({
                  v: 1,
                  path: "in/x",
                  frontmatter: {},
                  structure: { sections: [] },
                  imported: true,
                }),
              ),
              key,
              adForNoteMeta(kept),
            );
            key.fill(0);
          }),
          opts: { path: "moved/x" },
          // Everything but an old outline, which no seal carries forward.
          listed: { path: "moved/x", imported: true, structure: null },
        },
      ],
    ])("one proposal makes one note: a retry lands on %s", async (_when, c) => {
      const { item, kept } = await (c.first ?? afterNoAnswer())();

      const id = await (c.retry ?? ((i) => transport.proposals.accept(i, c.opts as never)))(item);

      expect(theOnlyNote()).toBe(id);
      if (kept !== undefined) expect(id).toBe(kept);
      if (c.body !== undefined) expect(await bodyOf(id)).toBe(c.body);
      if (c.listed !== undefined) expect(await listedAs(id)).toMatchObject(c.listed);
      c.check?.(id);
    });

    type LeftAlone = {
      /** How the first try ends: no answer (default), landed, or landed with its answer lost. */
      readonly first?: "no answer" | "landed" | "answer lost";
      /** A folder shared before the first try. */
      readonly shared?: string;
      /** What happens to the kept note between the tries. */
      readonly between?: (kept: string) => Promise<unknown>;
      /** How the server answers the retry's accept (default: it takes it). */
      readonly answer?: () => void;
      readonly opts?: Record<string, unknown>;
      /** The message the retry fails with; null for any. */
      readonly refusal: RegExp | null;
      readonly body?: string;
      readonly path?: string;
      readonly nothingElseSent?: boolean;
      readonly stillPrivate?: boolean;
    };
    const STAYS = /stays as it is/;
    const NOT_APPLIED = /changes made here were not applied/;

    it.each<[string, LeftAlone]>([
      [
        "the person made it private and typed in it",
        {
          shared: "in",
          between: async (kept) => {
            await transport.notes.updateMetadata(kept, { path: "priv/x" });
            expect(server.notes.get(kept)?.seal_key).toBe(0);
            await typeInto(transport, kept, "my private diary");
          },
          refusal: STAYS,
          body: "my private diary",
          path: "priv/x",
          nothingElseSent: true,
          stillPrivate: true,
        },
      ],
      [
        "the person typed in it",
        {
          between: async (kept) => {
            await typeInto(transport, kept, "typed since");
          },
          opts: { body: "the card's" },
          refusal: STAYS,
          body: "typed since",
        },
      ],
      [
        "an edit was accepted on it",
        {
          between: async (kept) => {
            await acceptedEdit(kept, "the accepted edit");
            // The accepted edit writes its head with op count 0 and leaves the metadata alone.
            expect(server.notes.get(kept)?.snapshot.op_count).toBe(0);
            expect(server.notes.get(kept)?.meta_version).toBe(1);
          },
          refusal: STAYS,
          body: "the accepted edit",
        },
      ],
      [
        "an edit was accepted on it, and the card moves it",
        {
          between: (kept) => acceptedEdit(kept, "the accepted edit"),
          opts: { path: "in/elsewhere" },
          refusal: STAYS,
          body: "the accepted edit",
          nothingElseSent: true,
        },
      ],
      [
        "an edit lands between the retry's two reads of its head",
        {
          between: async (kept) => editOnRead(kept, 2, "the edit", "before"),
          opts: { body: "card text" },
          refusal: STAYS,
          body: "the edit",
        },
      ],
      [
        "an edit lands just before the retry's write, which the server refuses",
        {
          between: async (kept) =>
            around(async (method, path, _body, send) => {
              if (method === "PATCH" && path.endsWith(`/notes/${kept}`)) {
                await landEdit(kept, "the edit");
              }
              return send();
            }),
          opts: { body: "card text" },
          refusal: null,
          body: "the edit",
        },
      ],
      [
        "an edit lands after the retry's head check, and the retry would move it into a shared folder",
        {
          shared: "work",
          between: async (kept) => editOnRead(kept, 1, "my private typing", "after"),
          opts: { path: "work/moved" },
          refusal: STAYS,
          body: "my private typing",
          stillPrivate: true,
        },
      ],
      [
        "the retry moved it, then found its text changed, and says what it did",
        {
          between: async (kept) => editOnRead(kept, 2, "the edit", "before"),
          opts: { path: "in/moved", body: "card text" },
          refusal: /moved where you asked/,
          body: "the edit",
          path: "in/moved",
        },
      ],
      [
        "the page locked since the first try: only that try's page knows its head",
        {
          between: async () => {
            transport.lock();
            await transport.unlock(SECRET);
            await transport.notes.list();
          },
          opts: { body: "card text" },
          refusal: STAYS,
          body: "B",
        },
      ],
      [
        "the person renamed it, though its head has not moved",
        {
          between: (kept) => transport.notes.updateMetadata(kept, { path: "in/theirs" }),
          opts: { body: "card text" },
          refusal: STAYS,
          body: "B",
          path: "in/theirs",
        },
      ],
      [
        "its head will not open",
        {
          between: async (kept) => junkHeadOf(kept),
          opts: { body: "the card's" },
          refusal: STAYS,
          nothingElseSent: true,
        },
      ],
      [
        "the first try landed",
        {
          answer: () => notPending(400, SETTLED),
          opts: { body: "changed" },
          refusal: NOT_APPLIED,
          body: "B",
        },
      ],
      [
        "the first try landed, on a server that does not name the reason",
        { answer: () => notPending(), opts: { body: "changed" }, refusal: NOT_APPLIED, body: "B" },
      ],
      [
        "the first try landed and two accepts raced",
        { answer: () => notPending(409), opts: { body: "changed" }, refusal: NOT_APPLIED },
      ],
      [
        "the first try landed, with no change on the card",
        { answer: () => notPending(400, SETTLED), refusal: /not applied/ },
      ],
      [
        "the first try landed and recorded the agent on the note, and its answer was lost",
        {
          first: "answer lost",
          between: async (kept) => {
            expect(server.notes.get(kept)?.origin).toEqual({ pairing_id: "pair_1" });
            server.resolved.push({ proposal_id: "prop_again", status: "accepted" });
          },
          answer: () => {},
          opts: { body: "changed" },
          refusal: /already settled/,
          body: "B",
          nothingElseSent: true,
        },
      ],
      [
        "the first try landed so long ago that its proposal is deleted",
        {
          first: "answer lost",
          between: async () => void server.resolved.splice(0),
          answer: () => {},
          opts: { body: "changed" },
          refusal: /already settled/,
          body: "B",
          nothingElseSent: true,
        },
      ],
      [
        "the first try landed, and the person has edited and moved the note since",
        {
          first: "landed",
          between: async (kept) => {
            await typeInto(transport, kept, "the person's own edit");
            await transport.notes.updateMetadata(kept, { path: "moved/by/them" });
          },
          answer: () => notPending(400, SETTLED),
          refusal: /not applied/,
          body: "the person's own edit",
          path: "moved/by/them",
        },
      ],
    ])("a retry leaves the note as it is, and says so, when %s", async (_when, c) => {
      if (c.shared) await transport.folders.settings.set(c.shared, "shared");
      const item = await newNoteItem();
      if (c.first === "landed") {
        acceptsAnswered(200);
        await transport.proposals.accept(item);
      } else if (c.first === "answer lost") {
        // The accept lands, but a proxy's page comes back in place of the server's answer.
        let lost = true;
        around(async (method, path, _body, send) => {
          if (!lost || method !== "POST" || !path.endsWith("/prop_again/accept")) return send();
          lost = false;
          await send();
          return new Response("<html>Bad Gateway</html>", { status: 502 });
        });
        await expect(transport.proposals.accept(item)).rejects.toMatchObject({ status: 502 });
      } else {
        await hungAcceptOf(item);
      }
      const kept = theOnlyNote();
      await c.between?.(kept);
      (c.answer ?? (() => acceptsAnswered(200)))();
      const sent = writes();

      const retry = transport.proposals.accept(item, c.opts as never);
      await (c.refusal
        ? expect(retry).rejects.toThrow(c.refusal)
        : expect(retry).rejects.toThrow());

      expect(theOnlyNote()).toBe(kept);
      if (c.nothingElseSent) expect(besidesTheAccept(sent)).toEqual([]);
      if (c.stillPrivate) {
        expect(server.notes.get(kept)).toMatchObject({ access: "private", seal_key: 0 });
        expect(server.notes.get(kept)?.snapshot.seal_key).toBe(0);
      }
      if (c.body !== undefined) expect(await bodyOf(kept)).toBe(c.body);
      if (c.path !== undefined) expect((await listedAs(kept))?.path).toBe(c.path);
    });

    type CannotFinish = {
      readonly arrange: () => Promise<{ item: Item; kept?: string }>;
      readonly opts?: Record<string, unknown>;
      readonly refusal: RegExp;
      readonly nothingSent?: boolean;
    };

    it.each<[string, CannotFinish]>([
      [
        "a note a bridge filed under its id is not taken for the kept one",
        {
          arrange: async () => {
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
            server.waiting.push({ proposal_id: "prop_again" });
            return { item };
          },
          opts: { body: "the reviewer's rewrite" },
          refusal: /was not made here/,
          nothingSent: true,
        },
      ],
      [
        "a quarantined kept note is refused before the accept",
        {
          arrange: async () => ({ item: (await quarantinedKept()).item }),
          opts: { body: "new text" },
          refusal: /could not be opened/,
          nothingSent: true,
        },
      ],
      [
        "a quarantined id is not made again under a shared key when its row goes missing",
        {
          arrange: async () => {
            const { item, kept } = await quarantinedKept();
            server.notes.delete(kept);
            return { item };
          },
          refusal: /could not be opened on this device earlier/,
          nothingSent: true,
        },
      ],
      [
        "a listing that hides the kept note gets a refusal, not a second note",
        {
          arrange: async () => {
            const item = await hungAccept();
            const kept = theOnlyNote();
            hideFromListings(kept);
            return { item, kept };
          },
          refusal: /could not be read/,
        },
      ],
      [
        "a create refused for moved rules keeps that message",
        {
          arrange: async () => {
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
            return { item };
          },
          refusal: /the rules moved/,
        },
      ],
      [
        "an accept that lands, then changes that fail, says the accept landed",
        {
          arrange: async () => {
            const item = await hungAccept();
            acceptsAnswered(200);
            around(async (method, path, _body, send) =>
              method === "PATCH" && path.includes("/notes/")
                ? json(500, { code: "server_error", message: "no" })
                : send(),
            );
            return { item };
          },
          opts: { body: "changed" },
          refusal: /Accepted, but your changes could not be saved/,
        },
      ],
    ])("a retry that cannot finish says why: %s", async (_when, c) => {
      const { item, kept } = await c.arrange();
      const sent = writes();

      await expect(transport.proposals.accept(item, c.opts as never)).rejects.toThrow(c.refusal);

      if (c.nothingSent) expect(sent).toEqual([]);
      if (kept !== undefined) expect(theOnlyNote()).toBe(kept);
    });

    describe("a discard or reject removes only an untouched note this page made, and names one it leaves", () => {
      type Settle = {
        readonly shared?: boolean;
        readonly reject?: boolean;
        /** What the person did to the kept note first; returns a check for after. */
        readonly before?: (kept: string) => Promise<(() => Promise<void>) | undefined>;
        /** The path the discard names for the note it leaves; undefined: it removes it. */
        readonly leaves?: string;
        readonly refused?: boolean;
      };

      it.each<[string, Settle]>([
        ["a discard of the untouched note, in a shared folder", { shared: true }],
        ["a discard of the untouched note, in a private folder", {}],
        ["a reject of the untouched note", { reject: true }],
        [
          "a discard once the person has typed in it",
          {
            before: async (kept) => {
              await typeInto(transport, kept, "mine now");
              return async () => expect(await bodyOf(kept)).toBe("mine now");
            },
            leaves: "in/x",
          },
        ],
        [
          "a discard once the person has moved it",
          {
            before: async (kept) => {
              await transport.notes.updateMetadata(kept, { path: "elsewhere/x" });
              return undefined;
            },
            leaves: "elsewhere/x",
          },
        ],
        [
          "a discard while it is open, with no listing of every note, and the typing in it saves",
          {
            before: async (kept) => {
              const opened = await transport.notes.readBody(kept, { opened: true });
              const sent = listings();
              return async () => {
                expect(sent).toEqual([]);
                await transport.notes.patchBody(kept, {
                  body: "typed before the save landed",
                  opCount: opened.opCount + 1,
                  previousSnapshotId: opened.snapshotId,
                });
                expect(await bodyOf(kept)).toBe("typed before the save landed");
              };
            },
            leaves: "in/x",
          },
        ],
        [
          "a discard after a lock",
          {
            before: async () => {
              transport.lock();
              await transport.unlock(SECRET);
              return undefined;
            },
            leaves: "in/x",
          },
        ],
        [
          "a discard the server refuses",
          {
            before: async () => {
              around(async (method, path, _body, send) =>
                method === "DELETE" && path.endsWith("/proposals/prop_again")
                  ? json(400, { code: "invalid_input", message: "proposal is not pending" })
                  : send(),
              );
              return undefined;
            },
            refused: true,
          },
        ],
      ])("%s", async (_when, c) => {
        if (c.shared) await transport.folders.settings.set("in", "shared");
        await hungAccept();
        const kept = theOnlyNote();
        const after = await c.before?.(kept);

        if (c.refused) {
          await expect(transport.proposals.dismiss("prop_again")).rejects.toThrow();
          expect(theOnlyNote()).toBe(kept);
          return;
        }
        const left = c.reject
          ? await transport.proposals.reject("prop_again", {})
          : await transport.proposals.dismiss("prop_again");

        if (c.leaves === undefined) {
          expect([...server.notes.keys()]).toHaveLength(0);
          if (!c.reject) expect(left).toBeNull();
        } else {
          expect(theOnlyNote()).toBe(kept);
          expect(left).toEqual({ noteId: kept, path: c.leaves });
        }
        await after?.();
      });

      it.each([
        ["a discard, on a page that has not listed", "dismiss", false],
        ["a discard, on a page that has listed", "dismiss", true],
        ["a reject, on a page that has listed", "reject", true],
      ] as const)("with no note behind it, %s names none and reads no listing of every note", async (_when, act, listedFirst) => {
        await newNoteItem();
        if (listedFirst) await transport.notes.list();
        const sent = listings();

        const left =
          act === "dismiss"
            ? await transport.proposals.dismiss("prop_again")
            : await transport.proposals.reject("prop_again", {});

        if (act === "dismiss") expect(left).toBeNull();
        if (listedFirst) expect(sent).toEqual([]);
      });

      const SAYS_SO = SETTLED;
      const NO_REASON = undefined;
      type TryEnds = {
        /** How the queue and History answer, or that they do not. */
        readonly lists: "pending" | "accepted" | "rejected" | "unreadable" | "not a list";
        readonly details?: Record<string, unknown> | undefined;
        /** Another device accepted onto the note, typed in it and undid its accept. */
        readonly typed?: boolean;
        readonly left: 0 | 1;
        readonly saysSettled: boolean;
      };
      it.each<[string, TryEnds]>([
        [
          "accepted by another device stays, since it may use it",
          { lists: "accepted", details: SAYS_SO, left: 1, saysSettled: true },
        ],
        [
          "settled, but not how, stays: a stray is better than a loss",
          { lists: "unreadable", details: SAYS_SO, left: 1, saysSettled: true },
        ],
        [
          "rejected goes: nobody asked for this text",
          { lists: "rejected", details: SAYS_SO, left: 0, saysSettled: true },
        ],
        [
          "refused with no reason, and accepted, stays",
          { lists: "accepted", details: NO_REASON, left: 1, saysSettled: true },
        ],
        [
          "refused with no reason, and rejected, goes",
          { lists: "rejected", details: NO_REASON, left: 0, saysSettled: true },
        ],
        [
          "refused with no reason, and not known to wait, stays",
          { lists: "unreadable", details: NO_REASON, left: 1, saysSettled: false },
        ],
        [
          "refused with no reason, by a server whose queue is not a list, stays",
          { lists: "not a list", details: NO_REASON, left: 1, saysSettled: false },
        ],
        [
          "refused with no reason, and still waiting, goes",
          { lists: "pending", details: NO_REASON, left: 0, saysSettled: false },
        ],
        [
          "refused with no reason, and waiting again with the note typed in, stays",
          { lists: "pending", details: NO_REASON, typed: true, left: 1, saysSettled: false },
        ],
      ])("this try's note, on a proposal %s", async (_when, c) => {
        const item = await newNoteItem();
        const row = { proposal_id: "prop_again", status: c.lists };
        if (c.lists === "pending") server.waiting.push(row);
        else if (c.lists === "unreadable" || c.lists === "not a list") {
          around(async (method, path, _body, send) => {
            if (method !== "GET" || !path.endsWith("/account/proposals")) return send();
            return c.lists === "not a list"
              ? json(200, {})
              : json(500, { code: "server_error", message: "no" });
          });
        } else server.resolved.push(row);
        notPending(400, c.details);
        if (c.typed) {
          around(async (method, path, _body, send) => {
            if (method === "POST" && path.endsWith("/accept")) {
              await landEdit(theOnlyNote(), "typed on another device");
            }
            return send();
          });
        }

        const refused = await transport.proposals.accept(item).catch((err: unknown) => err);

        // An answer, not a bug's TypeError, which reads as a lost connection.
        expect(refused).toBeInstanceOf(ApiErrorResponse);
        expect(NOT_APPLIED.test((refused as Error).message)).toBe(c.saysSettled);
        expect(server.notes.size).toBe(c.left);
      });
    });

    it("a retry's changes that never answer fail at the write deadline, and a Disconnect behind them runs", async () => {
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
  });

  describe("a write in the sharing lock is bounded", () => {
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
      await quiet();

      expect(settled).toBe(false);
      release();
      await unsharing;
      expect(gets).toBe(6);
    });

    // A save runs outside the lock and carries none: tests/unit/lib/api/client.test.ts.
    it.each<[string, (a: ReturnType<typeof createApiClient>) => Promise<unknown>]>([
      ["a batch", (a) => a.notes.batch({ notes: [], docs: [] })],
      ["a create", (a) => a.notes.create({} as never)],
      ["an accept", (a) => a.proposals.accept("p", {} as never)],
      ["an approve", (a) => a.bridges.approve("r", "pair_b", "w", 1)],
      ["a revoke", (a) => a.bridges.revoke("b")],
    ])("%s carries a deadline", async (_name, call) => {
      const signals: Array<AbortSignal | null | undefined> = [];
      const spy = globalThis.fetch as unknown as MockInstance<typeof fetch>;
      spy.mockImplementation(async (_input, init) => {
        signals.push(init?.signal);
        return json(200, {});
      });
      await call(createApiClient());
      expect(signals).toHaveLength(1);
      expect(signals[0] != null).toBe(true);
    });
  });

  describe("a document that will not open stops only the writes that need it", () => {
    const WOULD_NOT_OPEN = /would not open/;

    /** Serve document `name` as junk until the returned function is called. */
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
            docs.map((d) => (d.name === name ? { ...d, payload: JUNK } : d)),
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

    /** Refuse the next batch as stale, and serve `name` as junk on every read after it. */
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
          docs.map((d) => (d.name === name ? { ...d, payload: JUNK } : d)),
        );
      });
    }

    const batches = () => server.calls.filter((c) => c.path.endsWith("/notes/batch"));
    const keyOf = (id: string) => server.notes.get(id)?.seal_key;
    const trashOnly = (id: string) => [
      { note_id: id, expected_version: expect.any(Number), trashed: true },
    ];

    /** `write` is refused in the app's own words, and no write reaches the server. */
    async function refusedWithNothingSent(write: () => Promise<unknown>) {
      const from = server.calls.length;
      await expect(write()).rejects.toMatchObject({
        message: expect.stringMatching(WOULD_NOT_OPEN),
        forPerson: true,
      });
      expect(sentSince(from).filter((c) => c.method !== "GET")).toEqual([]);
    }

    it("a trash lands past a folders, rules or bridges document that will not open, and plans nothing from it", async () => {
      await transport.folders.dirs.create("kept");
      const [first, second, third] = await Promise.all(
        ["p/a", "p/b", "p/c"].map((path) => transport.notes.createNote({ body: "x", path })),
      );
      if (!first || !second || !third) throw new Error("notes missing");

      // Folders: a trash and a purge of a private note.
      let heal = junkDoc("folders");
      await transport.notes.delete(first.note_id);
      expect(server.notes.get(first.note_id)?.deleted_at).not.toBeNull();
      await transport.notes.purge(first.note_id);
      expect(server.notes.has(first.note_id)).toBe(false);
      heal();

      // Rules: the trash sends only itself, and a bridge-filed note awaiting its
      // confirm beside it is left alone until a write can read them.
      await transport.folders.settings.set("work", "trusted");
      const filed = await transport.notes.createNote({ body: "f", path: "work/f" });
      const trashed = await transport.notes.createNote({ body: "t", path: "work/t" });
      server.markBridgeCreated(filed.note_id);
      heal = junkDoc("access_rules");
      await transport.notes.list();
      const before = batches().length;

      await transport.notes.delete(trashed.note_id);

      expect(server.notes.get(trashed.note_id)?.deleted_at).not.toBeNull();
      expect(server.notes.get(filed.note_id)?.deleted_at).toBeNull();
      const sent = batches().slice(before);
      expect(sent).toHaveLength(1);
      expect(sent[0]?.body).toMatchObject({ docs: [], doc_checks: [] });
      expect((sent[0]?.body as { notes: unknown[] }).notes).toEqual(trashOnly(trashed.note_id));
      expect(server.notes.get(filed.note_id)?.level_confirmed).toBe(false);
      heal();
      await transport.notes.updateMetadata(trashed.note_id, {}).catch(() => undefined);
      await transport.notes.list();
      await vi.waitFor(() => expect(server.notes.get(filed.note_id)?.level_confirmed).toBe(true));

      // Bridges.
      await approve(0x21, "breq_trash");
      heal = junkDoc("bridges");
      await transport.notes.delete(second.note_id);
      expect(server.notes.get(second.note_id)?.deleted_at).not.toBeNull();
      heal();

      // Folders again, only on the read of a retry.
      refuseOnceThenJunk("folders");
      await transport.notes.delete(third.note_id);
      expect(server.notes.get(third.note_id)?.deleted_at).not.toBeNull();
    });

    it("an un-share runs past a folders or bridges document, and the rules for bridges go under this page's key", async () => {
      await transport.folders.dirs.create("kept");
      await approve(0x22, "breq_unshare");
      const notes: Record<string, string> = {};
      for (const f of ["w1", "w2", "w4"]) {
        await transport.folders.settings.set(f, "shared");
        notes[f] = (await transport.notes.createNote({ body: "x", path: `${f}/a` })).note_id;
        expect(keyOf(notes[f] as string)).toBe(1);
      }
      const unshared = (f: string) => {
        const row = server.notes.get(notes[f] as string);
        expect(row?.seal_key).toBe(0);
        expect(row?.access).toBe("private");
      };

      const heal = junkDoc("folders");
      await transport.folders.settings.set("w1", null);
      await transport.folders.settings.set("w2", "private");
      for (const f of ["w1", "w2"]) unshared(f);
      heal();

      junkDoc("bridges");
      await transport.folders.settings.set("w4", null);
      unshared("w4");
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

    it("an un-share past a bridges document that will not open leaves out a row on an older shared key", async () => {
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

    it("every other write that needs the document is refused in the person's words, with nothing sent", async () => {
      await transport.folders.dirs.create("kept");
      await transport.folders.settings.set("work", "shared");
      await transport.folders.settings.set("work/mine", "private");
      await approve(0x23, "breq_raise");
      const shared = await transport.notes.createNote({ body: "x", path: "work/a" });
      const raised = await transport.notes.createNote({ body: "x", path: "work/mine/a" });
      const priv = await transport.notes.createNote({ body: "x", path: "p/a" });
      expect(keyOf(raised.note_id)).toBe(0);

      // Folders: a rename, a share, a create and a folder create.
      let heal = junkDoc("folders");
      await refusedWithNothingSent(() =>
        transport.notes.updateMetadata(priv.note_id, { path: "renamed" }),
      );
      await refusedWithNothingSent(() => transport.folders.settings.set("new", "shared"));
      await refusedWithNothingSent(() => transport.notes.createNote({ body: "n", path: "n" }));
      await refusedWithNothingSent(() => transport.folders.dirs.create("nope"));
      heal();

      // Rules: an un-share needs the rules it changes.
      heal = junkDoc("access_rules");
      await refusedWithNothingSent(() => transport.folders.settings.set("work", null));
      expect(keyOf(shared.note_id)).toBe(1);
      heal();

      // Bridges: a rule removal that would raise a note is refused, not lost.
      heal = junkDoc("bridges");
      await refusedWithNothingSent(() => transport.folders.settings.set("work/mine", null));
      heal();
      await transport.folders.settings.set("work/mine", null);
      expect(keyOf(raised.note_id)).toBe(1);

      // Bridges, with a shared key this page has not seen: even an un-share.
      heal = junkDoc("bridges", { shared_key_version: 2 });
      await refusedWithNothingSent(() => transport.folders.settings.set("work", null));
      expect(keyOf(shared.note_id)).toBe(1);
      heal();

      // Folders again, only on the read of a share's retry.
      refuseOnceThenJunk("folders");
      await refusedWithNothingSent(() => transport.folders.settings.set("new", "shared"));
    });

    it.each<{ junk: "folders" | "access_rules" | "bridges"; payBy: "rotate" | "share" | "save" }>([
      { junk: "folders", payBy: "rotate" },
      { junk: "access_rules", payBy: "share" },
      { junk: "bridges", payBy: "save" },
    ])("a revoke's DELETE goes past junk $junk, and its rotation waits only for the rules and pins to open", async ({
      junk,
      payBy,
    }) => {
      await transport.folders.dirs.create("kept");
      await transport.folders.settings.set("work", "shared");
      const note = await transport.notes.createNote({ body: "x", path: "work/a" });
      const kept = await approve(0x27, "breq_kept");
      const victim = await approve(0x26, "breq_gone");
      const read = await transport.notes.readBody(note.note_id, { fresh: true });
      const save = () =>
        transport.notes.patchBody(note.note_id, {
          body: "after",
          opCount: read.opCount + 1,
          previousSnapshotId: read.snapshotId,
        });
      const heal = junkDoc(junk);

      if (payBy === "rotate") {
        await transport.bridges.revoke(victim.bridge_id);
      } else {
        await expect(transport.bridges.revoke(victim.bridge_id)).rejects.toThrow(/Disconnected/);
      }

      expect(server.calls.some((c) => c.method === "DELETE" && c.path.includes("/bridges/"))).toBe(
        true,
      );
      const listed = (await transport.bridges.list()).find((b) => b.bridge_id === victim.bridge_id);
      expect(listed).toMatchObject({ revoked_at: expect.any(String) });
      expect(listed).not.toHaveProperty("revoke_unconfirmed");
      if (payBy !== "rotate") {
        expect(server.sharedKeyVersion()).toBe(1);
        expect(keyOf(note.note_id)).toBe(1);
        // Owed: a save asks for the rotation first, and that needs the document.
        const from = server.calls.length;
        await expect(save()).rejects.toThrow(WOULD_NOT_OPEN);
        expect(sentSince(from).filter((c) => c.method !== "GET")).toEqual([]);
        heal();
        if (payBy === "share") {
          await transport.folders.settings.set("more", "shared");
        } else {
          // A folders document that will not open does not stop it, and the
          // save itself then conflicts with the re-seal.
          junkDoc("folders");
          await save().catch(() => undefined);
        }
      }

      expect(server.sharedKeyVersion()).toBe(2);
      expect(keyOf(note.note_id)).toBe(2);
      const wrapped = (id: string) =>
        server.bridges.find((b) => b.bridge_id === id)?.shared_key_version;
      expect(wrapped(kept.bridge_id)).toBe(2);
      expect(wrapped(victim.bridge_id)).toBe(1);
    });

    it("while a rotation is owed, a trash lands and leaves the rules where they are", async () => {
      const own = await transport.notes.createNote({ body: "x", path: "own/a" });
      await transport.folders.settings.set("own/a", "shared", "file");
      const inside = await transport.notes.createNote({ body: "x", path: "work/a" });
      await transport.folders.settings.set("work", "shared");
      await transport.folders.settings.set("work/a", "shared", "file");
      await approve(0x31, "breq_keep");
      const gone = await approve(0x32, "breq_gone");
      failRotations(1);
      await expect(transport.bridges.revoke(gone.bridge_id)).rejects.toThrow(/did not finish/);
      const before = batches().length;
      const rules = server.docs.get("access_rules")?.version;

      await transport.notes.delete(own.note_id);

      expect(server.notes.get(own.note_id)?.deleted_at).not.toBeNull();
      const sent = batches().slice(before);
      expect(sent).toHaveLength(1);
      expect(sent[0]?.body).toMatchObject({ docs: [] });
      expect((sent[0]?.body as { notes: unknown[] }).notes).toEqual(trashOnly(own.note_id));

      await transport.folders.dirs.delete("work");

      expect(server.notes.get(inside.note_id)?.deleted_at).not.toBeNull();
      expect(server.docs.get("access_rules")?.version).toBe(rules);
    });
  });

  describe("a lock that cuts a revoke short leaves what it owes with its account", () => {
    it("during the revoke's own read: it stays pending, and the next rotation waits for it", async () => {
      await sharedNote();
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
      expect(server.bridges.find((b) => b.bridge_id === kept.bridge_id)?.shared_key_version).toBe(
        1,
      );
    });

    it("during the revoke's DELETE: the rotation stays owed, though the server stops saying so", async () => {
      await sharedNote();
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
      const row = server.bridges.find((b) => b.bridge_id === victim.bridge_id);
      if (!row) throw new Error("bridge missing");
      row.shared_key_version = 0;

      const created = await transport.notes.createNote({ body: "new", path: "work/new" });

      expect(server.sharedKeyVersion()).toBe(2);
      expect(server.notes.get(created.note_id)?.seal_key).toBe(2);
    });
  });

  describe("an approve that crosses a rotation gives the new bridge the next key", () => {
    it("a revoke started during the approve, whose rotation fails, waits for it and keeps it pinned", async () => {
      await sharedNote();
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
      await sharedNote();
      const victim = await approve(0xb6, "breq_a");
      failRotations(1);
      await expect(transport.bridges.revoke(victim.bridge_id)).rejects.toThrow(/did not finish/);
      const first = await requestFor(0xb7, "breq_b");
      const second = await requestFor(0xb8, "breq_c");

      const [a, b] = await Promise.all([
        transport.bridges.approve(first, APPROVAL_SECRET),
        transport.bridges.approve(second, APPROVAL_SECRET),
      ]);

      expect(server.sharedKeyVersion()).toBe(2);
      for (const { bridge_id } of [a, b]) {
        expect(server.bridges.find((r) => r.bridge_id === bridge_id)?.shared_key_version).toBe(2);
      }
    });
  });

  describe("sharing writes racing other tabs, devices, locks and late answers", () => {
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

    /**
     * Holds the first request `matches` picks until `release()`: its answer when
     * `when` is "answer" (it has landed on the server), the request itself when
     * "request" (the server has not seen it yet).
     */
    function holdNext(
      matches: (method: string, path: string, body: Record<string, unknown> | undefined) => boolean,
      when: "answer" | "request" = "answer",
    ) {
      let release: () => void = () => undefined;
      const hold = new Promise<void>((resolve) => {
        release = resolve;
      });
      let held = false;
      around(async (method, path, body, send) => {
        if (held || !matches(method, path, body)) return send();
        held = true;
        if (when === "request") {
          await hold;
          return send();
        }
        const res = await send();
        await hold;
        return res;
      });
      return {
        release: () => release(),
        reached: () => vi.waitFor(() => expect(held).toBe(true)),
      };
    }

    type Read = { snapshotId: string; opCount: number };
    /** Saves `body` in tab `t` on top of the head `read` saw. */
    const saveOn = (t: Transport, id: string, read: Read, body = "typed") =>
      t.notes.patchBody(id, {
        body,
        opCount: read.opCount + 1,
        previousSnapshotId: read.snapshotId,
      });

    const isListing = (method: string, path: string) =>
      method === "GET" && path.endsWith("/account/notes");

    /** The seal keys of the saves sent after call `from`. */
    const savedKeys = (from: number) =>
      sentSince(from, "PATCH").map((c) => (c.body?.snapshot as { seal_key: number }).seal_key);

    /** Shares work/a, approves a bridge and disconnects it with the rotation refused once. */
    async function oweRotation(opts: { read?: boolean } = {}) {
      const note = await sharedNote();
      const victim = await approve(0xc1, "breq_owed");
      let read: Awaited<ReturnType<Transport["notes"]["readBody"]>> | undefined;
      if (opts.read) {
        await transport.notes.list();
        read = await transport.notes.readBody(note.note_id);
      }
      failRotations(1);
      await expect(transport.bridges.revoke(victim.bridge_id)).rejects.toThrow(/did not finish/);
      const saveRead = () => {
        if (!read) throw new Error("the note was not read");
        return saveOn(transport, note.note_id, read);
      };
      return { note, victim, saveRead };
    }

    describe("another tab's rotation landing between a read's documents and its account", () => {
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
      // two requests. It does not refuse: an older number blocks shared writes
      // only, until the next read, and a shared write reads inside the lock.
      it.each<[string, (victimId: string) => Promise<void>]>([
        [
          "a plain read, documents old and account new",
          async (victimId) => {
            splitRead("documents first", () => revokedElsewhere(victimId));
            await transport.folders.dirs.list();
          },
        ],
        [
          "a plain read, account old and documents new",
          async (victimId) => {
            splitRead("account first", () => revokedElsewhere(victimId));
            await transport.folders.dirs.list();
          },
        ],
        [
          "a plain read, both old with a newer listing",
          async (victimId) => {
            let armed = true;
            around(async (method, path, _body, send) => {
              if (!armed || method !== "GET" || !path.endsWith("/vault-docs")) return send();
              armed = false;
              const docs = await send();
              await send();
              await revokedElsewhere(victimId);
              await transport.notes.list();
              return docs;
            });
            await transport.folders.dirs.list();
          },
        ],
        [
          "a write, with the other tab's rotation waiting on it",
          async (victimId) => {
            const other = await unlocked();
            let revoking: Promise<void> = Promise.resolve();
            let armed = true;
            around(async (method, path, _body, send) => {
              if (!armed || method !== "GET" || !path.endsWith("/vault-docs")) return send();
              armed = false;
              const res = await send();
              revoking = other.bridges.revoke(victimId);
              await whileWaiting(revoking);
              return res;
            });
            await transport.folders.settings.set("later", "shared");
            await revoking;
            other.lock();
          },
        ],
      ])("%s does not refuse", async (_when, act) => {
        await sharedNote();
        await approve(0xd3, "breq_a");
        const victim = await approve(0xd4, "breq_b");

        await act(victim.bridge_id);

        expect(server.sharedKeyVersion()).toBe(2);
      });
    });

    describe("a bridge approved while a rotation lands is pinned and given the newest key", () => {
      it.each<[string, "approve" | "pin", "tab" | "device"]>([
        ["another tab's rotation during the approve's POST", "approve", "tab"],
        ["another tab's rotation between the pin and the wrap", "pin", "tab"],
        ["another device's rotation between the pin and the wrap", "pin", "device"],
      ])("%s", async (_when, at, by) => {
        await sharedNote();
        const kept = await approve(0xe8, "breq_a");
        const victim = await approve(0xe9, "breq_b");
        const request = await requestFor(0xea, "breq_c");
        const other = await unlocked();
        let revoking: Promise<void> = Promise.resolve();
        let fired = false;
        const race = async () => {
          fired = true;
          if (by === "device") {
            await asAnotherDevice(() => other.bridges.revoke(victim.bridge_id));
            return;
          }
          revoking = other.bridges.revoke(victim.bridge_id);
          await whileWaiting(revoking);
        };
        around(async (method, path, _body, send) => {
          if (!fired && at === "approve" && method === "POST" && path.endsWith("/approve")) {
            await race();
          }
          const res = await send();
          if (!fired && at === "pin" && method === "POST" && path.endsWith("/notes/batch")) {
            await race();
          }
          return res;
        });

        const fresh = await transport.bridges.approve(request, APPROVAL_SECRET);
        await revoking;
        other.lock();
        await transport.bridges.revoke(kept.bridge_id);

        expect(server.sharedKeyVersion()).toBe(3);
        const row = server.bridges.find((b) => b.bridge_id === fresh.bridge_id);
        expect(row?.shared_key_version).toBe(3);
        expect(await pinned()).toContain(request.public_key);
        await transport.notes.createNote({ body: "after", path: "work/after" });
      });

      it("an approve and a revoke at once in one tab keep both pins", async () => {
        await sharedNote();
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
    });

    describe("an owed rotation is paid by the next shared write", () => {
      type Owed = Awaited<ReturnType<typeof oweRotation>>;
      it.each<[string, { read?: boolean }, (owed: Owed) => Promise<void>]>([
        [
          "three creates at once land, on one rotation",
          {},
          async () => {
            const created = await Promise.all([
              transport.notes.createNote({ body: "1", path: "work/one" }),
              transport.notes.createNote({ body: "2", path: "work/two" }),
              transport.notes.createNote({ body: "3", path: "work/three" }),
            ]);
            expect(server.sharedKeyVersion()).toBe(2);
            for (const { note_id } of created) expect(server.notes.get(note_id)?.seal_key).toBe(2);
          },
        ],
        [
          "an approve whose rotation failed is tried again by the next approve",
          {},
          async () => {
            const request = await requestFor(0xc4, "breq_b");
            failRotations(1);
            await expect(transport.bridges.approve(request, APPROVAL_SECRET)).rejects.toMatchObject(
              { status: 500 },
            );

            const fresh = await transport.bridges.approve(request, APPROVAL_SECRET);

            expect(server.sharedKeyVersion()).toBe(2);
            const row = server.bridges.find((b) => b.bridge_id === fresh.bridge_id);
            expect(row?.shared_key_version).toBe(2);
          },
        ],
        [
          // The rotation re-seals the head the save was based on, with the same text.
          "a save lands on the head the rotation re-sealed",
          { read: true },
          async ({ note, saveRead }) => {
            const saved = await saveRead();
            expect(server.sharedKeyVersion()).toBe(2);
            const fresh = await unlocked();
            const head = await fresh.notes.readBody(note.note_id);
            expect(head).toMatchObject({ snapshotId: saved.snapshotId, body: "typed" });
            fresh.lock();
          },
        ],
        [
          "a save asks again, and goes by the rules the rotation read",
          { read: true },
          async ({ saveRead }) => {
            const other = await unlocked();
            await other.folders.settings.set("work", null);
            other.lock();
            const sent = server.calls.length;

            await saveRead().catch(() => undefined);

            expect(savedKeys(sent)).toEqual([0]);
          },
        ],
        [
          "a save whose rotation fails again surfaces the transport's own error",
          { read: true },
          async ({ saveRead }) => {
            server.injectBridge(bridgeKey(0xc2).b64);
            await expect(saveRead()).rejects.toMatchObject({
              status: expect.any(Number),
              message: expect.stringMatching(/did not approve/),
            });
          },
        ],
        [
          "a save after this tab's rotation still conflicts with another device's write",
          { read: true },
          async ({ note, victim, saveRead }) => {
            await transport.bridges.revoke(victim.bridge_id).catch(() => undefined);
            const other = await unlocked();
            await asAnotherDevice(() => typeInto(other, note.note_id, "theirs"));
            other.lock();

            await expect(saveRead()).rejects.toMatchObject({ status: 409 });
          },
        ],
      ])("%s", async (_when, opts, act) => {
        await act(await oweRotation(opts));
      });
    });

    describe("a listing held across this tab's writes", () => {
      it.each<[string, () => Promise<unknown>]>([
        ["a create during it", async () => undefined],
        [
          "a create during it, with a newer listing landing first",
          // A write that lists afresh, so a listing newer than the create lands first.
          () => transport.folders.settings.set("other", "private"),
        ],
      ])("keeps %s, which a rename then lands on", async (_when, between) => {
        await transport.notes.createNote({ body: "x", path: "work/a" });
        await transport.notes.list();
        const held = holdNext(isListing);
        const listing = transport.notes.list();
        await held.reached();
        const created = await transport.notes.createNote({ body: "new", path: "new/note" });
        await between();
        held.release();
        await listing;

        await transport.notes.updateMetadata(created.note_id, { path: "new/renamed" });
      });

      it("does not lower the key of this tab's own share made meanwhile", async () => {
        const note = await transport.notes.createNote({ body: "x", path: "work/a" });
        await transport.notes.list();
        const held = holdNext(isListing);
        const listing = transport.notes.list();
        await held.reached();
        await transport.folders.settings.set("work", "shared");
        held.release();
        await listing;

        await typeInto(transport, note.note_id, "typed");

        expect(server.notes.get(note.note_id)?.snapshot.seal_key).toBe(1);
      });
    });

    describe("a rename of a note that left sharing keeps it on the content key and listed", () => {
      it.each<[string, (key: Uint8Array) => Promise<string>]>([
        [
          "after a listing that crossed this tab's save and another tab's un-share",
          async () => {
            const note = await sharedNote();
            const other = await unlocked();
            await transport.notes.list();
            const read = await transport.notes.readBody(note.note_id);
            const held = holdNext(isListing, "request");
            const listing = transport.notes.list();
            await held.reached();
            await saveOn(transport, note.note_id, read);
            await other.folders.settings.set("work", null);
            expect(server.notes.get(note.note_id)?.seal_key).toBe(0);
            held.release();
            await listing;
            other.lock();
            await transport.notes.updateMetadata(note.note_id, {
              frontmatter: { secret: "detail" },
            });
            return note.note_id;
          },
        ],
        [
          "after a save's late answer crossed this tab's own un-share",
          async () => {
            const note = await sharedNote();
            await transport.notes.list();
            const read = await transport.notes.readBody(note.note_id);
            const held = holdNext((method) => method === "PATCH");
            const save = saveOn(transport, note.note_id, read);
            await held.reached();
            await transport.folders.settings.set("work", null);
            expect(server.notes.get(note.note_id)?.seal_key).toBe(0);
            held.release();
            await save;
            await transport.notes.updateMetadata(note.note_id, {
              frontmatter: { secret: "detail" },
            });
            return note.note_id;
          },
        ],
        [
          // With no metadata the other tab reads it as having no place, so private:
          // the rename holds it there and takes the row to key 0 in the same write.
          "a shared row listed with no metadata, renamed",
          async () => {
            const note = await sharedNote();
            const row = server.notes.get(note.note_id);
            if (!row) throw new Error("note missing");
            row.meta = null;
            const other = await unlocked();
            await other.notes.list();
            await other.notes.updateMetadata(note.note_id, { path: "work/renamed" });
            other.lock();
            return note.note_id;
          },
        ],
      ])("%s", async (_when, renamed) => {
        const key = await contentKey();

        const noteId = await renamed(key);

        const row = server.notes.get(noteId);
        if (!row?.meta) throw new Error("no metadata");
        expect(row.seal_key).toBe(0);
        expect(() => decryptEnvelope(row.meta as string, key, adForNoteMeta(noteId))).not.toThrow();
        const fresh = await unlocked();
        expect((await fresh.notes.list()).map((n) => n.note_id)).toContain(noteId);
        fresh.lock();
        key.fill(0);
      });
    });

    describe("an accept seals under the key this tab's own reads give", () => {
      type Arranged = { tab: Transport; noteId: string };
      it.each<[string, (key: Uint8Array) => Promise<Arranged>, number]>([
        [
          "after a share that lands across a lock and another device's un-share",
          async () => {
            const note = await transport.notes.createNote({ body: "x", path: "work/a" });
            await transport.notes.list();
            const held = holdNext(
              (method, path, body) =>
                method === "POST" &&
                path.endsWith("/notes/batch") &&
                Array.isArray(body?.notes) &&
                (body.notes as unknown[]).length > 0,
            );
            const sharing = transport.folders.settings.set("work", "shared");
            await held.reached();
            transport.lock();
            const other = await unlocked();
            await asAnotherDevice(() => other.folders.settings.set("work", null));
            other.lock();
            await transport.unlock(SECRET);
            held.release();
            await sharing.catch(() => undefined);
            return { tab: transport, noteId: note.note_id };
          },
          0,
        ],
        [
          "after a lock, and another tab's un-share",
          async () => {
            const note = await sharedNote();
            await transport.notes.list();
            transport.lock();
            const other = await unlocked();
            await other.folders.settings.set("work", null);
            other.lock();
            await transport.unlock(SECRET);
            return { tab: transport, noteId: note.note_id };
          },
          0,
        ],
        [
          "after its own save under the content key, with the shared details served again",
          async () => {
            const note = await sharedNote();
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
            row.meta = sharedMeta;
            row.seal_key = 1;
            await other.notes.list();
            return { tab: other, noteId: note.note_id };
          },
          0,
        ],
        [
          "after rows naming key numbers that wrap at the key derivation",
          async () => {
            const a = await transport.notes.createNote({ body: "x", path: "work/a" });
            const b = await sharedNote("work/b", "y");
            const rowA = server.notes.get(a.note_id);
            if (!rowA) throw new Error("note missing");
            // Sealed under key 1, which a revoked bridge is about to be left holding.
            const oldMeta = rowA.meta;
            await rotateOnce([0xd1, 0xd2]);
            const other = await unlocked();
            for (const named of [2 ** 32 + 1, 1.5, -(2 ** 32) + 1]) {
              rowA.meta = oldMeta;
              rowA.seal_key = named;
              // Each of these derives key 1 if it reaches the derivation. One that
              // names a shared key is listed, unopened, only for removal.
              const listed = (await other.notes.list()).find((n) => n.note_id === a.note_id);
              if (listed) expect(listed).toMatchObject({ unreadable: true, path: null });
            }
            await other.folders.settings.list().catch(() => undefined);
            return { tab: other, noteId: b.note_id };
          },
          2,
        ],
        [
          "after a head that would not open named key 7",
          async () => {
            const note = await sharedNote();
            const row = server.notes.get(note.note_id);
            if (!row) throw new Error("note missing");
            const good = row.snapshot;
            row.snapshot = { ...good, payload: JUNK, seal_key: 7 };
            const other = await unlocked();
            await other.notes.list();
            await expect(other.notes.readBody(note.note_id)).rejects.toBeDefined();
            row.snapshot = good;
            return { tab: other, noteId: note.note_id };
          },
          1,
        ],
      ])("%s", async (_when, arrange, expected) => {
        const key = await contentKey();
        const { tab, noteId } = await arrange(key);
        const keys = acceptEverything();

        await tab.proposals.accept({
          proposal: editProposal(noteId, "edit", key),
          body: "edit",
        } as never);

        expect(keys).toEqual([expected]);
        if (tab !== transport) tab.lock();
        key.fill(0);
      });

      it("refused because the key moved, it reads again and lands under the new key", async () => {
        const key = await contentKey();
        const note = await sharedNote();
        const other = await unlocked();
        await other.notes.list();
        await other.notes.readBody(note.note_id);
        await other.folders.settings.list();
        await rotateOnce([0xd5, 0xd6]);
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
    });

    describe("a refused request is sent again only when a retry can change the answer", () => {
      it("an approve is sent again only while the server says the key moved, three times at most", async () => {
        await sharedNote();
        let answer = json(409, { code: "conflict", message: "moved", details: {} });
        let posts = 0;
        intercept((method, path) => {
          if (method !== "POST" || !path.endsWith("/approve")) return null;
          posts++;
          return answer.clone();
        });

        await expect(
          transport.bridges.approve(await requestFor(0xc6, "breq_a"), APPROVAL_SECRET),
        ).rejects.toMatchObject({ status: 409 });
        expect(posts).toBe(3);

        answer = json(500, { code: "internal", message: "down" });
        posts = 0;
        await expect(
          transport.bridges.approve(await requestFor(0xc7, "breq_b"), APPROVAL_SECRET),
        ).rejects.toMatchObject({ status: 500 });
        expect(posts).toBe(1);
      });

      it("an approve refused because the key moved wraps the current key", async () => {
        const note = await sharedNote();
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
        const row = server.bridges.find((b) => b.bridge_id === fresh.bridge_id);
        expect(row?.shared_key_version).toBe(2);
        expect(server.notes.get(note.note_id)?.seal_key).toBe(2);
        other.lock();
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

      it("an accept's re-read that finds the documents disagree refuses, with nothing sent again", async () => {
        const key = await contentKey();
        const note = await sharedNote();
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

      it("a save refused as stale re-lists only when a key was named, and a failed list does not hide the refusal", async () => {
        const note = await sharedNote();
        await transport.notes.list();
        const read = await transport.notes.readBody(note.note_id);
        let answer: unknown = { code: "conflict", message: "stale" };
        let lists = 0;
        let failLists = false;
        intercept((method, path) => {
          if (isListing(method, path)) {
            lists++;
            if (failLists) return json(500, { code: "internal", message: "down" });
          }
          if (method === "PATCH" && path.includes("/notes/")) return json(409, answer);
          return null;
        });
        const save = () => saveOn(transport, note.note_id, read);

        await expect(save()).rejects.toMatchObject({ status: 409 });
        expect(lists).toBe(0);

        answer = { code: "conflict", message: "named", details: { seal_key: 2 } };
        failLists = true;
        await expect(save()).rejects.toMatchObject({ status: 409, message: "named" });
        expect(lists).toBe(1);
      });
    });

    describe("a rotation's answer settles only the debt it paid", () => {
      it("a late answer does not clear the debt of a newer revoke", async () => {
        const note = await sharedNote();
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

        await saveOn(transport, note.note_id, read).catch(() => undefined);

        expect(server.sharedKeyVersion()).toBe(3);
        expect(savedKeys(sent)).not.toContain(2);
      });

      it("one that lands across a lock of the same account is recorded", async () => {
        const note = await sharedNote();
        await approve(0xbc, "breq_a");
        const victim = await approve(0xbd, "breq_b");
        const held = holdNext(
          (_method, path, body) => path.endsWith("/notes/batch") && body?.rotation !== undefined,
        );
        const revoking = transport.bridges.revoke(victim.bridge_id);
        await held.reached();
        transport.lock();
        await transport.unlock(SECRET);
        held.release();
        await revoking.catch(() => undefined);
        expect(server.sharedKeyVersion()).toBe(2);
        await transport.notes.list();

        await typeInto(transport, note.note_id, "typed");

        expect(server.sharedKeyVersion()).toBe(2);
        expect(server.notes.get(note.note_id)?.snapshot.seal_key).toBe(2);
      });
    });

    describe("a save refused because another tab moved the key", () => {
      type Moved = { other: Transport; noteId: string; change: () => Promise<void> };
      it.each<[string, () => Promise<Moved>, { opened?: boolean }, number]>([
        [
          "by sharing the note",
          async () => {
            const note = await transport.notes.createNote({ body: "x", path: "work/a" });
            const other = await unlocked();
            await other.notes.list();
            await transport.notes.list();
            const change = async () => {
              await transport.folders.settings.set("work", "shared");
              expect(server.notes.get(note.note_id)?.seal_key).toBe(1);
            };
            return { other, noteId: note.note_id, change };
          },
          { opened: true },
          1,
        ],
        [
          "by a rotation, seen in the documents only",
          async () => {
            const note = await sharedNote();
            const other = await unlocked();
            await other.notes.list();
            const change = async () => {
              await rotateOnce([0xd9, 0xda]);
              await other.folders.settings.list();
            };
            return { other, noteId: note.note_id, change };
          },
          {},
          2,
        ],
      ])("%s drops the cached body, reads the new head, then lands", async (_when, arrange, readAgain, expected) => {
        const { other, noteId, change } = await arrange();
        const opened = await other.notes.readBody(noteId);
        await change();
        await expect(saveOn(other, noteId, opened)).rejects.toMatchObject({ status: 409 });

        const again = await other.notes.readBody(noteId, readAgain);
        expect(again.snapshotId).toBe(server.notes.get(noteId)?.snapshot.snapshot_id);
        expect(again.snapshotId).not.toBe(opened.snapshotId);
        await saveOn(other, noteId, again);

        expect(server.notes.get(noteId)?.snapshot.seal_key).toBe(expected);
        other.lock();
      });
    });

    describe("nothing is sealed under a key older than one this page has seen", () => {
      it("a move into a shared folder while a rotation is owed stays private and seals nothing under the old key", async () => {
        await sharedNote();
        const moving = await transport.notes.createNote({ body: "y", path: "more/b" });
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

        await transport.notes.updateMetadata(moving.note_id, { path: "work/b" });

        expect(sent.flatMap((b) => b.keys)).not.toContain(1);
        expect(server.notes.get(moving.note_id)).toMatchObject({ seal_key: 0, access: "private" });
      });

      it("a share whose head opens under a newer key than the server reports is refused", async () => {
        const key = await contentKey();
        await sharedNote();
        const moving = await transport.notes.createNote({ body: "y", path: "more/b" });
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
        const sent = server.calls.length;
        intercept((method, path) =>
          method === "GET" && path.endsWith(`/notes/${moving.note_id}`) ? json(200, head) : null,
        );

        await expect(transport.folders.settings.set("more", "shared")).rejects.toThrow(
          /older shared key/,
        );

        expect(
          batchedFor(sent, moving.note_id).map((n) => (n as { seal_key?: number }).seal_key),
        ).not.toContain(1);
        expect(server.notes.get(moving.note_id)?.seal_key).toBe(0);
        key.fill(0);
      });

      it("a batch whose plan another device's rules write crossed is planned again, losing no rule", async () => {
        await transport.notes.createNote({ body: "x", path: "work/a" });
        const note = await transport.notes.createNote({ body: "y", path: "more/b" });
        await transport.folders.settings.set("work", "shared");
        let moved = false;
        around(async (method, path, _body, send) => {
          if (!moved && method === "GET" && path.endsWith(`/notes/${note.note_id}`)) {
            moved = true;
            // A plain read in this tab sees the other device's write mid-plan.
            const other = await unlocked();
            await asAnotherDevice(() => other.folders.settings.set("elsewhere", "trusted"));
            other.lock();
            await transport.folders.dirs.list();
          }
          return send();
        });

        await transport.folders.settings.set("more", "shared");

        expect(moved).toBe(true);
        const key = await contentKey();
        const doc = server.docs.get("access_rules");
        const rules = decodeRules(
          decryptEnvelope(
            doc?.payload as string,
            key,
            adForVaultDoc("access_rules", doc?.version ?? 0),
          ),
        );
        expect(rules.map((r) => r.folder_path).sort()).toEqual(["elsewhere", "more", "work"]);
        key.fill(0);
      });
    });

    it("a note whose head this tab could no longer open reads as readable again once it opens and is kept", async () => {
      const note = await sharedNote("work/x");
      server.markBridgeCreated(note.note_id);
      const row = server.notes.get(note.note_id);
      if (!row) throw new Error("note missing");
      const good = row.snapshot;
      row.snapshot = { ...good, payload: JUNK };
      await transport.notes.list();
      await transport.folders.settings.set("work", null);
      await expect(transport.notes.list()).resolves.toContainEqual(
        expect.objectContaining({ note_id: note.note_id, unreadable: true }),
      );
      row.snapshot = good;

      await transport.notes.keep(note.note_id);

      await expectListedReadable(note.note_id);
    });
  });
});

describe("sharing writes, on the vault", () => {
  const KEY = new Uint8Array(32).fill(1);
  const conflict = () =>
    new ApiErrorResponse(409, { code: "conflict", message: "the vault changed since it was read" });

  /** A vault over an api that lists nothing, unless `over` says otherwise, for `account()`. */
  function stubVault(over: Record<string, unknown>, account: () => string) {
    const api = {
      proposals: { list: async () => [] },
      notes: { list: async () => [] },
      vaultDocs: { list: async () => [] },
      account: { get: async () => ({ shared_key_version: 1 }) },
      bridges: { list: async () => [] },
      ...over,
    };
    return createSealedVault({ api: api as never, getKey: () => KEY, getAccountId: account });
  }

  type Switch = {
    account: string;
    batches: number;
    docs: number;
    vault: ReturnType<typeof createSealedVault>;
    /** Another account unlocks in this page: the vault is cleared for "B". */
    unlockAnother(): void;
  };

  /** A vault for account "A" whose api `over(s)` may call `s.unlockAnother()` mid-write. */
  function switching(over: (s: Switch) => Record<string, unknown> = () => ({})): Switch {
    const s = {
      account: "A",
      batches: 0,
      docs: 0,
      unlockAnother() {
        s.account = "B";
        s.vault.clear();
      },
    } as Switch;
    s.vault = stubVault(over(s), () => s.account);
    return s;
  }

  /** A shared note row, its metadata sealed under shared key 1. */
  const sharedRow = () => ({
    note_id: "n",
    meta: encryptEnvelope(
      new TextEncoder().encode(
        JSON.stringify({ v: 1, path: "work/secret", frontmatter: {}, structure: null }),
      ),
      sharedKeyFor(KEY, 1),
      adForNoteMeta("n"),
    ),
    meta_version: 1,
    access: "shared",
    seal_key: 1,
    deleted_at: null,
    created_at: "",
    updated_at: "",
    head_snapshot_id: "s",
  });

  type SwitchCase = {
    when: string;
    over?: (s: Switch) => Record<string, unknown>;
    start: (s: Switch) => Promise<unknown>;
    sent?: Partial<Pick<Switch, "batches" | "docs">>;
  };
  const switchCases: ReadonlyArray<SwitchCase> = [
    {
      when: "a retry does not replay a write the server refused",
      over: (s) => ({
        notes: {
          list: async () => [],
          batch: async () => {
            s.batches++;
            s.unlockAnother();
            throw conflict();
          },
        },
      }),
      start: (s) =>
        s.vault.mutate(() => ({
          rules: [{ folder_path: "private-project", access: "shared", kind: "folder" }],
          shares: { key: "private-project", kind: "folder" },
        })),
      sent: { batches: 1 },
    },
    {
      when: "a batch is not sent once the unlock lands during its head fetches",
      over: (s) => ({
        notes: {
          list: async () => [sharedRow()],
          get: async () => {
            s.unlockAnother();
            return { note_id: "n", snapshot_id: "s", ciphertext: "", seal_key: 1 };
          },
          batch: async () => {
            s.batches++;
            return { notes: [], docs: [] };
          },
        },
      }),
      start: (s) => {
        s.vault.gate.owe();
        return s.vault.writing((w) => w.rotateOwed());
      },
      sent: { batches: 0 },
    },
    {
      when: "a write waiting for the lock does not run",
      over: (s) => ({
        vaultDocs: {
          list: async () => {
            s.docs++;
            return [];
          },
        },
      }),
      start: async (s) => {
        let release: () => void = () => undefined;
        const hold = new Promise<void>((resolve) => {
          release = resolve;
        });
        const holding = s.vault.writing(() => hold);
        const queued = s.vault.mutate(() => ({}));
        await vi.waitFor(() => expect(s.docs).toBe(1));
        s.unlockAnother();
        release();
        await holding;
        return queued;
      },
      sent: { docs: 1 },
    },
    {
      when: "a step of a write held across the unlock is refused",
      start: (s) =>
        s.vault.writing(async (w) => {
          s.unlockAnother();
          await w.mutate(() => ({}));
        }),
    },
  ];
  it.each(
    switchCases.map((c) => [c.when, c] as const),
  )("once another account unlocks: %s", async (_when, { over, start, sent }) => {
    const s = switching(over);

    await expect(start(s)).rejects.toBeInstanceOf(TransportLockedError);
    expect({ batches: s.batches, docs: s.docs }).toMatchObject(sent ?? {});
  });

  it("a rotation that lands after another account unlocks says nothing about that account", async () => {
    let land: ((res: { notes: never[]; docs: never[] }) => void) | undefined;
    const s = switching(() => ({
      notes: {
        list: async () => [],
        batch: () =>
          new Promise((resolve) => {
            land = resolve;
          }),
      },
    }));
    s.vault.gate.owe();
    const rotating = s.vault.writing((w) => w.rotateOwed());
    await vi.waitFor(() => expect(land).toBeDefined());
    s.unlockAnother();
    s.vault.gate.owe();

    land?.({ notes: [], docs: [] });
    await rotating;

    expect(s.vault.gate.version()).toBe(1);
    expect(s.vault.gate.shared()).toEqual({ ok: false, refusal: { code: "rotate_first" } });
  });

  it("an owed rotation on the last attempt says the key change has to finish first", async () => {
    let batches = 0;
    const vault = stubVault(
      {
        notes: {
          list: async () => [],
          batch: async () => {
            batches++;
            if (batches === 2) vault.gate.owe();
            throw conflict();
          },
        },
      },
      () => "A",
    );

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
    const vault = stubVault({}, () => "A");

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
  const WOULD_SHARE = refused({ code: "would_share" });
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
    /** The gate to ask; `at(v)` when left out. */
    readonly make?: () => SealGate;
    readonly arrange?: (g: SealGate) => void;
    readonly ask: (g: SealGate) => Decision | number;
    readonly answer: Decision | number;
    readonly v?: number;
  };
  const table = (cases: ReadonlyArray<Case>) =>
    it.each(cases.map((c) => [c.when, c] as const))("%s", (_when, c) => {
      const g = c.make ? c.make() : at(c.v);
      c.arrange?.(g);
      expect(c.ask(g)).toEqual(c.answer);
    });
  const owe = (g: SealGate) => g.owe();

  describe("a private level, or a note last seen under key 0, is key 0", () => {
    table([
      { when: "a private new note", ask: (g) => g.create("private"), answer: key(0) },
      {
        when: "a private new note while a rotation is owed",
        arrange: owe,
        ask: (g) => g.create("private"),
        answer: key(0),
      },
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

  describe("nothing is shared while a rotation is owed", () => {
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

  describe("nothing new goes under a shared key on a note this page could not open", () => {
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

  describe("the shared key is the page's own version, never one the server names", () => {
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

  describe("a save of a body read under an older key is read again", () => {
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

  describe("last seen is the lower of the listing and the body read", () => {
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

  describe("only the person's own act moves a note toward agents", () => {
    const listedAndRead = (listedUnder: number, readUnder: number) => (g: SealGate) => {
      g.observeListing([listed("n", listedUnder)], g.writeMark());
      g.observeBody("n", readUnder);
    };
    table([
      ...(["share", "move", "restore", "create"] as const).map((intent) => ({
        when: `${intent} may`,
        ask: (g: SealGate) => g.raise(intent),
        answer: key(1),
      })),
      ...(["own", "share", "move", "restore", "create"] as const).map((intent) => ({
        when: `${intent} ${intent === "own" ? "may" : "may not"}, on a note the person made private`,
        ask: (g: SealGate) => g.raise(intent, true),
        answer: intent === "own" ? key(1) : WOULD_SHARE,
      })),
      ...(["automatic", "bridge-filed"] as const).map((intent) => ({
        when: `${intent} may not`,
        ask: (g: SealGate) => g.raise(intent),
        answer: WOULD_SHARE,
      })),
      {
        when: "a rotation owed stops the ones that may",
        arrange: owe,
        ask: (g) => g.raise("share"),
        answer: ROTATE_FIRST,
      },
      {
        when: "a rotation owed does not turn a may not into a wait",
        arrange: owe,
        ask: (g) => g.raise("automatic"),
        answer: WOULD_SHARE,
      },
      {
        when: "a body the server refused under 0, with the gate still giving 0, would be a raise",
        arrange: listedAndRead(1, 0),
        ask: (g) => g.bodyAgain("n", "accept", 0),
        answer: WOULD_SHARE,
      },
      {
        when: "a body the server refused under a key the gate still gives goes back to be read",
        arrange: listedAndRead(1, 1),
        ask: (g) => g.bodyAgain("n", "accept", 1),
        answer: refused({ code: "stale_key", current: 1 }),
      },
      {
        when: "a body the gate now gives another key goes again",
        arrange: listedAndRead(2, 1),
        ask: (g) => g.bodyAgain("n", "accept", 1),
        answer: key(2),
      },
    ]);
  });

  describe("metadata on a row under an older key goes back to be re-planned", () => {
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

  describe("a bridge is given no key while a rotation is owed", () => {
    table([
      { when: "nothing owed", v: 2, ask: (g) => g.wrap(), answer: key(2) },
      { when: "owed", arrange: owe, ask: (g) => g.wrap(), answer: ROTATE_FIRST },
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

  it("a Disconnect click stops wraps for its key at once, and changes nothing else until it is recorded", () => {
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

  describe("an older version from the server is refused, and moves nothing", () => {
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

  describe("an older-version refusal holds back shared writes only, until a read passes", () => {
    it("refuses shared seals and wraps, and not key 0", () => {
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

    it("a device record that could not be written refuses shared writes, and Re-secure sharing too", () => {
      const g = createSealGate({ getAccountId: () => "A" });
      g.owner().recordFailed(true);
      g.owner().resecuring(true);
      expect(g.shared(true)).toEqual({ ok: false, refusal: { code: "no_record" } });
      expect(g.create("private")).toEqual({ ok: true, key: 0 });
    });
  });

  describe("a note last seen under the content key, then listed on a shared key", () => {
    const gateWith = (level: "private" | "shared" | null) => () => {
      const g = createSealGate({ getAccountId: () => "A", levelOf: () => level });
      g.wrote("n", 0, "own/a");
      g.observeListing([listed("n", 1)], g.writeMark());
      return g;
    };
    /** This device wrote `n` at own/a (private); listings then name other places. */
    const replayedPlace = () => {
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
      return g;
    };
    /** This device wrote `n` at own/a (private); a listing then names the row with no
     *  metadata, and the rules then share own/a. */
    const listedWithoutMeta = () => {
      let level: "private" | "shared" = "private";
      const g = createSealGate({
        getAccountId: () => "A",
        levelOf: (p) => (p === null ? null : level),
      });
      g.wrote("n", 0, "own/a");
      g.observeListing([{ noteId: "n", sealKey: 0, metaNull: true, path: null }], g.writeMark());
      level = "shared";
      g.observeListing([listed("n", 1)], g.writeMark());
      return g;
    };
    /** Tab a's place absorbed from tab b, whose copy is older; the place is then shared. */
    const olderTabCopy = () => {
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
      return a;
    };
    table([
      {
        when: "a body stays on key 0 when its last private place is private",
        make: gateWith("private"),
        ask: (g) => g.body("n", "accept"),
        answer: key(0),
      },
      {
        when: "a body stays on key 0 when the rules give its place no level",
        make: gateWith(null),
        ask: (g) => g.body("n", "accept"),
        answer: key(0),
      },
      {
        when: "a body goes under the shared key when the rules share its place",
        make: gateWith("shared"),
        ask: (g) => g.body("n", "accept"),
        answer: key(1),
      },
      {
        when: "metadata does not go on top of it either",
        make: gateWith("private"),
        ask: (g) => g.note("n"),
        answer: WOULD_SHARE,
      },
      {
        when: "metadata goes under the shared key when the rules share its place",
        make: gateWith("shared"),
        ask: (g) => g.note("n"),
        answer: key(1),
      },
      {
        when: "a listing's place only confirms or takes away the one this device wrote: metadata",
        make: replayedPlace,
        ask: (g) => g.note("n"),
        answer: WOULD_SHARE,
      },
      {
        when: "a listing's place only confirms or takes away the one this device wrote: a body",
        make: replayedPlace,
        ask: (g) => g.body("n", "accept"),
        answer: key(0),
      },
      {
        when: "a listing's place only confirms or takes away the one this device wrote: no metadata",
        make: listedWithoutMeta,
        ask: (g) => g.body("n", "accept"),
        answer: key(0),
      },
      {
        when: "a tab whose copy is older does not take away the place another tab wrote",
        make: olderTabCopy,
        ask: (g) => g.note("n"),
        answer: key(1),
      },
      {
        when: "rules below their mark vouch for nothing",
        make: gateWith("shared"),
        arrange: (g) => {
          g.observeDocs(1, 1, new Map([["access_rules", 5]]));
          g.observeDocs(1, 1, new Map([["access_rules", 4]]));
        },
        ask: (g) => g.body("n", "accept"),
        answer: key(0),
      },
      {
        when: "the body read under the shared key ends it",
        make: gateWith("private"),
        arrange: (g) => g.observeBody("n", 1, true),
        ask: (g) => g.body("n", "save"),
        answer: key(1),
      },
      {
        when: "a save read under key 0 has to read again, since the head moved",
        make: gateWith("shared"),
        arrange: (g) => g.observeBody("n", 0),
        ask: (g) => g.body("n", "save"),
        answer: refused({ code: "stale_key", current: 1 }),
      },
      {
        when: "this device's own write ends it",
        make: gateWith("private"),
        arrange: (g) => g.wrote("n", 1),
        ask: (g) => g.body("n", "accept"),
        answer: key(1),
      },
    ]);
  });

  describe("a lock keeps the device record per account, and drops what the next read shows", () => {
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
        answer: QUARANTINED,
      },
    ]);

    it("a revoke, and any debt an owner takes on, stay with the account they started for", () => {
      let account: string | null = "A";
      const g = createSealGate({ getAccountId: () => account });
      const owner = g.owner();
      owner.revoke("pair_a");
      g.clear();
      expect(g.isRevoked("pair_a")).toBe(true);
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
      // A debt the owner takes on while locked is the started account's too.
      account = null;
      owner.owe();
      account = "A";
      expect(g.shared()).toEqual(ROTATE_FIRST);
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

  describe("a landed rotation raises the floor and clears what was owed", () => {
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
      {
        when: "a late answer for an older rotation does not lower the floor",
        v: 3,
        arrange: (g) => g.owner().rotated(2),
        ask: (g) => g.version(),
        answer: 3,
      },
    ]);
  });
});
