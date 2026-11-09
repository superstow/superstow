/**
 * The device record, end to end on the fake server: what the gate must not
 * forget has to hold after a reload and in a second tab. A "reload" is a new
 * transport on the same record, which is all a page keeps. A second tab is two
 * transports on one record at once.
 */

import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { createApiClient } from "@/lib/api/client";
import type { KdfParams, Proposal } from "@/lib/api/types";
import { clientIdStore } from "@/lib/client-id";
import {
  adForLocalPrefs,
  adForNoteMeta,
  adForProposal,
  adForProposalMeta,
  adForSnapshot,
  adForVaultDoc,
  decryptEnvelope,
  deriveKek,
  encryptEnvelope,
  fingerprintOf,
  sharedKeyFor,
  unwrapContentKey,
} from "@/lib/crypto";
import { PlanError } from "@/lib/folders/plan";
import { encodeFolders, encodeRules, VaultDocError } from "@/lib/folders/vault-docs";
import { encodeMeta } from "@/lib/notes/sealed-meta";
import { createTestSessionStore } from "@/lib/session/store";
import {
  type DeviceRecord,
  decodeRecord,
  deviceRecordName,
  encodeRecord,
  recordEpoch,
} from "@/lib/transport/device-record";
import { createHttpTransport } from "@/lib/transport/http";
import { createSealGate } from "@/lib/transport/seal-gate";
import { asApiError, createSealedVault } from "@/lib/transport/sealed-vault";
import type { Transport } from "@/lib/transport/types";
import { APPROVAL_SECRET, type FakeServer, installFakeServer } from "./fake-server";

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

type Store = {
  readonly data: Map<string, string>;
  readonly writes: string[];
  get(key: string): Promise<string | undefined>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
};

/** What IndexedDB is to a page: outlives it, and is shared with its other tabs. */
function createMemoryStore(): Store {
  const data = new Map<string, string>();
  const writes: string[] = [];
  return {
    data,
    writes,
    get: (k) => Promise.resolve(data.get(k)),
    set: (k, v) => {
      data.set(k, v);
      writes.push(k);
      return Promise.resolve();
    },
    delete: (k) => {
      data.delete(k);
      return Promise.resolve();
    },
  };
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
const down = () => json(503, { code: "unavailable", message: "down" });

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

const isDelete = (method: string, path: string) =>
  method === "DELETE" && /\/bridges\/[^/]+$/.test(path);
const isBatch = (method: string, path: string) =>
  method === "POST" && path.endsWith("/notes/batch");

const proposal = (id: string, target: string): Proposal =>
  ({
    proposal_id: id,
    pairing_id: "pair_x",
    target_note_id: target,
    base_snapshot_id: null,
    body_ciphertext: "",
    status: "pending",
    created_at: "2026-10-10T00:00:00Z",
  }) as unknown as Proposal;

describe("the device record", () => {
  let server: FakeServer;
  let store: Store;
  const open: Transport[] = [];

  /** A page of this browser: every page on one store is the same device. */
  async function page(on: Store | null = store): Promise<Transport> {
    const api = createApiClient({ sessionStore: createTestSessionStore(), clientIdStore });
    const t = createHttpTransport({
      api,
      draftBackend: {} as never,
      deviceBackend: on,
    } as Parameters<typeof createHttpTransport>[0]);
    await t.unlock(SECRET);
    open.push(t);
    return t;
  }

  async function approve(t: Transport, fill: number, id: string) {
    const k = bridgeKey(fill);
    server.addBridgeRequest({
      request_id: id,
      public_key: k.b64,
      fingerprint: k.fingerprint,
      label: id,
    });
    const r = await t.bridges.find(k.fingerprint);
    return t.bridges.approve(r as NonNullable<typeof r>, APPROVAL_SECRET);
  }

  async function contentKey(): Promise<Uint8Array> {
    const door = server.wraps[0];
    if (!door) throw new Error("the account has no door");
    const kek = await deriveKek(SECRET.passphrase, door.kdf_params);
    return unwrapContentKey(door.wrapped_key, kek, SECRET.accountId);
  }

  /** Everything the server holds, to put back later as a backup restore would. */
  function backup() {
    const docs = new Map([...server.docs].map(([k, v]) => [k, { ...v }]));
    const notes = new Map(
      [...server.notes].map(([k, v]) => [k, { ...v, snapshot: { ...v.snapshot } }]),
    );
    const bridges = server.bridges.map((b) => ({ ...b }));
    const version = server.sharedKeyVersion();
    return () => {
      server.docs.clear();
      for (const [k, v] of docs) server.docs.set(k, v);
      server.notes.clear();
      for (const [k, v] of notes) server.notes.set(k, v);
      server.bridges.splice(0, server.bridges.length, ...bridges);
      server.setSharedKeyVersion(version);
    };
  }

  /** Seals sent under a shared key in a request, by what the request is. */
  function sharedSeals() {
    const out: string[] = [];
    for (const { method, path, body } of server.calls) {
      if (method === "PATCH") {
        const k = (body?.snapshot as { seal_key?: number } | undefined)?.seal_key ?? 0;
        if (k > 0) out.push(`patch:${k}`);
      }
      if (method === "POST" && path === "/notes" && (body?.seal_key as number) > 0) {
        out.push(`create:${body?.seal_key}`);
      }
      if (method === "POST" && path === "/notes/batch") {
        const notes = (body?.notes as Array<{ seal_key?: number }> | undefined) ?? [];
        for (const n of notes) if ((n.seal_key ?? 0) > 0) out.push(`reseal:${n.seal_key}`);
      }
    }
    return out;
  }

  /** The wraps a batch carried, for this bridge. */
  const wrapsFor = (bridgeId: string) =>
    server.calls.flatMap(({ path, body }) => {
      if (path !== "/notes/batch") return [];
      const rotation = body?.rotation as
        | { wraps: Array<{ pairing_id: string }>; shared_key_version: number }
        | undefined;
      return (rotation?.wraps ?? [])
        .filter((w) => w.pairing_id === bridgeId)
        .map(() => rotation?.shared_key_version);
    });

  beforeEach(() => {
    server = installFakeServer(KDF);
    server.requireExactBridges();
    store = createMemoryStore();
  });
  afterEach(() => {
    for (const t of open.splice(0)) t.lock();
    vi.restoreAllMocks();
  });

  describe("spec 26 case 2 and spec 69 across a reload: a shared key rolled back", () => {
    /** Two bridges, one disconnected and the key moved on: then the server goes
     *  back to before that, whole, and the page reloads. */
    async function rolledBack() {
      const t = await page();
      await t.folders.settings.set("work", "shared");
      await t.notes.createNote({ body: "x", path: "work/a" });
      const keep = await approve(t, 0x11, "breq_keep");
      const gone = await approve(t, 0x12, "breq_gone");
      const restore = backup();
      await t.bridges.revoke(gone.bridge_id);
      expect(server.sharedKeyVersion()).toBe(2);
      t.lock();
      restore();
      server.calls.length = 0;
      return { keep, gone };
    }

    it("a new shared note is refused, with nothing under the key the bridge holds", async () => {
      await rolledBack();
      const t = await page();
      await expect(t.notes.createNote({ body: "new", path: "work/new" })).rejects.toThrow(
        /older shared key/,
      );
      expect(sharedSeals()).toEqual([]);
    });

    it("O1: private work goes on while it is refused", async () => {
      await rolledBack();
      const t = await page();
      const made = await t.notes.createNote({ body: "mine", path: "private/x" });
      expect(server.notes.get(made.note_id)?.seal_key).toBe(0);
      await t.notes.updateMetadata(made.note_id, { path: "private/y" });
      expect((await t.notes.list()).find((n) => n.note_id === made.note_id)?.path).toBe(
        "private/y",
      );
      await t.folders.dirs.create("private");
      await t.folders.dirs.move("private", "elsewhere");
      expect((await t.notes.list()).find((n) => n.note_id === made.note_id)?.path).toBe(
        "elsewhere/y",
      );
      await t.notes.delete(made.note_id);
      await t.notes.purge(made.note_id);
      expect(server.notes.has(made.note_id)).toBe(false);
      expect(sharedSeals()).toEqual([]);
    });
  });

  describe("O1 in the session that saw it: tests that used to pin the refusal", () => {
    it("a private rename, trash, restore and purge run with the server behind", async () => {
      const t = await page();
      await t.folders.settings.set("work", "shared");
      await t.notes.createNote({ body: "s", path: "work/a" });
      const mine = await t.notes.createNote({ body: "p", path: "own/a" });
      const gone = await approve(t, 0x21, "breq_gone");
      const restore = backup();
      await t.bridges.revoke(gone.bridge_id);
      restore();
      server.calls.length = 0;

      await t.notes.updateMetadata(mine.note_id, { path: "own/b" });
      await t.notes.delete(mine.note_id);
      await t.notes.restore(mine.note_id);
      await t.notes.purge(mine.note_id);
      expect(server.notes.has(mine.note_id)).toBe(false);
      expect(sharedSeals()).toEqual([]);
    });

    it("taking a rule off is a sharing edit: refused while the rules may be a replay", async () => {
      const t = await page();
      await t.folders.settings.set("work", "shared");
      await t.folders.settings.set("other", "shared");
      const gone = await approve(t, 0x24, "breq_gone");
      const restore = backup();
      await t.bridges.revoke(gone.bridge_id);
      restore();
      await t.folders.settings.list();
      await expect(t.folders.settings.delete("work")).rejects.toThrow(/Re-secure sharing/);
      await expect(t.folders.settings.set("work", "private")).rejects.toThrow(/Re-secure sharing/);
    });

    it("a save reads again before it refuses, so a server back on its feet costs nothing", async () => {
      const t = await page();
      await t.folders.settings.set("work", "shared");
      const note = await t.notes.createNote({ body: "s", path: "work/a" });
      const gone = await approve(t, 0x25, "breq_gone");
      await t.bridges.revoke(gone.bridge_id);
      const read = await t.notes.readBody(note.note_id, { fresh: true });
      const now = server.sharedKeyVersion();
      server.setSharedKeyVersion(now - 1);
      await t.folders.settings.list();
      server.setSharedKeyVersion(now);
      await t.notes.patchBody(note.note_id, {
        body: "after",
        opCount: read.opCount,
        previousSnapshotId: read.snapshotId,
      });
      expect(server.notes.get(note.note_id)?.snapshot.seal_key).toBe(now);
    });

    it("a shared save, a share, and an approve stay refused, and say what to do", async () => {
      const t = await page();
      await t.folders.settings.set("work", "shared");
      const note = await t.notes.createNote({ body: "s", path: "work/a" });
      const gone = await approve(t, 0x22, "breq_gone");
      const restore = backup();
      await t.bridges.revoke(gone.bridge_id);
      const read = await t.notes.readBody(note.note_id, { fresh: true });
      restore();
      // Reading the documents is what shows it. A save with no read since is sealed
      // under the floor, which no revoked bridge holds, and the server refuses it.
      await t.folders.settings.list();
      server.calls.length = 0;

      await expect(
        t.notes.patchBody(note.note_id, {
          body: "after",
          opCount: read.opCount,
          previousSnapshotId: read.snapshotId,
        }),
      ).rejects.toMatchObject({
        message: expect.stringMatching(/Re-secure sharing/),
        forPerson: true,
      });
      // Refused inside a sharing write, by the gate, not by the save's own check.
      await expect(t.folders.settings.set("more", "shared")).rejects.toMatchObject({
        message: expect.stringMatching(/Re-secure sharing/),
        forPerson: true,
      });
      await expect(approve(t, 0x23, "breq_new")).rejects.toThrow(/Re-secure sharing/);
      expect(sharedSeals()).toEqual([]);
      expect(server.bridges.some((b) => b.label === "breq_new")).toBe(false);
    });
  });

  describe("spec 26 case 3 across a reload: sharing rules replayed", () => {
    async function replayed() {
      const t = await page();
      await t.folders.settings.set("work", "shared");
      const note = await t.notes.createNote({ body: "x", path: "work/a" });
      const rules = {
        ...(server.docs.get("access_rules") as { payload: string; version: number }),
      };
      const sharedRules = {
        ...(server.docs.get("shared_rules") as { payload: string; version: number }),
      };
      await t.folders.settings.set("work", "private");
      expect(server.notes.get(note.note_id)?.seal_key).toBe(0);
      t.lock();
      return { note, rules, sharedRules };
    }

    it("the note stays private, a new note there is refused, and a sharing edit is refused", async () => {
      const { note, rules, sharedRules } = await replayed();
      server.docs.set("access_rules", rules);
      server.docs.set("shared_rules", sharedRules);
      server.calls.length = 0;
      const t = await page();
      await t.notes.list();
      await vi.waitFor(() => expect(server.notes.get(note.note_id)?.seal_key).toBe(0));

      await expect(t.notes.createNote({ body: "new", path: "work/new" })).rejects.toThrow(
        /Re-secure sharing/,
      );
      await expect(t.folders.settings.set("work", "trusted")).rejects.toThrow(/Re-secure sharing/);
      expect(sharedSeals()).toEqual([]);
    });

    it("the bound version: the old document under a newer number will not open", async () => {
      const { rules, sharedRules } = await replayed();
      const now = server.docs.get("access_rules")?.version ?? 0;
      server.docs.set("access_rules", { ...rules, version: now });
      server.docs.set("shared_rules", { ...sharedRules, version: now });
      server.calls.length = 0;
      const t = await page();
      await expect(t.notes.createNote({ body: "new", path: "work/new" })).rejects.toThrow();
      expect(sharedSeals()).toEqual([]);
    });
  });

  describe("157: a Disconnect that did not land", () => {
    async function notLanded(pinWriteToo = false) {
      const t = await page();
      await t.folders.settings.set("work", "shared");
      const note = await t.notes.createNote({ body: "x", path: "work/a" });
      const gone = await approve(t, 0x31, "breq_gone");
      const kept = await approve(t, 0x32, "breq_kept");
      let on = true;
      intercept((method, path) => {
        if (on && isDelete(method, path)) return down();
        if (on && pinWriteToo && isBatch(method, path)) return down();
        return null;
      });
      await expect(t.bridges.revoke(gone.bridge_id)).rejects.toThrow(/Disconnect it again/);
      on = false;
      t.lock();
      server.calls.length = 0;
      return { note, gone, kept };
    }

    it("after a reload, a shared save is refused, with no wrap and no seal", async () => {
      const { note, gone } = await notLanded();
      const t = await page();
      const read = await t.notes.readBody(note.note_id, { fresh: true });
      await expect(
        t.notes.patchBody(note.note_id, {
          body: "after",
          opCount: read.opCount,
          previousSnapshotId: read.snapshotId,
        }),
      ).rejects.toMatchObject({
        message: expect.stringMatching(/Disconnect it again/),
        forPerson: true,
      });
      expect(sharedSeals()).toEqual([]);
      expect(wrapsFor(gone.bridge_id)).toEqual([]);
    });

    it("after a reload, a new shared note is refused, and the row says not confirmed", async () => {
      const { gone } = await notLanded();
      const t = await page();
      await expect(t.notes.createNote({ body: "new", path: "work/new" })).rejects.toThrow(
        /Disconnect it again/,
      );
      expect(sharedSeals()).toEqual([]);
      const row = (await t.bridges.list()).find((b) => b.bridge_id === gone.bridge_id);
      expect(row).toMatchObject({ revoke_unconfirmed: true });
    });

    it("refused pin write and refused DELETE, a reload, a rotation owed: no wrap for that key", async () => {
      const { gone, kept } = await notLanded(true);
      const t = await page();
      await expect(t.notes.createNote({ body: "new", path: "work/new" })).rejects.toThrow();
      expect(wrapsFor(gone.bridge_id)).toEqual([]);
      // A retry that lands pays the rotation, for the bridge that stayed only.
      await t.bridges.revoke(gone.bridge_id);
      expect(wrapsFor(gone.bridge_id)).toEqual([]);
      expect(wrapsFor(kept.bridge_id)).toEqual([2]);
    });

    it("in another tab: its shared save is refused too", async () => {
      const a = await page();
      await a.folders.settings.set("work", "shared");
      const note = await a.notes.createNote({ body: "x", path: "work/a" });
      const gone = await approve(a, 0x33, "breq_gone");
      const b = await page();
      const read = await b.notes.readBody(note.note_id, { fresh: true });
      intercept((method, path) => (isDelete(method, path) ? down() : null));
      await expect(a.bridges.revoke(gone.bridge_id)).rejects.toThrow(/Disconnect it again/);
      server.calls.length = 0;
      await expect(
        b.notes.patchBody(note.note_id, {
          body: "after",
          opCount: read.opCount,
          previousSnapshotId: read.snapshotId,
        }),
      ).rejects.toThrow(/Disconnect it again/);
      expect(sharedSeals()).toEqual([]);
    });

    it("the record is written before the DELETE is sent", async () => {
      const t = await page();
      await t.folders.settings.set("work", "shared");
      const gone = await approve(t, 0x34, "breq_gone");
      const before: unknown[] = [];
      const spy = globalThis.fetch as unknown as MockInstance<typeof fetch>;
      const inner = spy.getMockImplementation();
      spy.mockImplementation(async (input, init) => {
        if ((init?.method ?? "GET") === "DELETE") {
          // A page opened at this very moment already knows.
          const other = await page();
          before.push(other.bridges.list());
          before[0] = await before[0];
        }
        return (inner as typeof fetch)(input, init);
      });
      await t.bridges.revoke(gone.bridge_id);
      expect(
        (before[0] as Array<{ bridge_id: string; revoke_unconfirmed?: boolean }>).find(
          (b) => b.bridge_id === gone.bridge_id,
        ),
      ).toMatchObject({ revoke_unconfirmed: true });
    });
  });

  describe("75: a rotation owed, after a reload", () => {
    it("a save pays the rotation first: nothing goes under the old key", async () => {
      const t = await page();
      await t.folders.settings.set("work", "shared");
      const note = await t.notes.createNote({ body: "x", path: "work/a" });
      const gone = await approve(t, 0x41, "breq_gone");
      const kept = await approve(t, 0x42, "breq_kept");
      let on = true;
      intercept((method, path, body) => {
        if (on && isBatch(method, path) && (body as { rotation?: unknown }).rotation) return down();
        return null;
      });
      await expect(t.bridges.revoke(gone.bridge_id)).rejects.toThrow();
      on = false;
      t.lock();
      server.calls.length = 0;

      const after = await page();
      const read = await after.notes.readBody(note.note_id, { fresh: true });
      await after.notes
        .patchBody(note.note_id, {
          body: "after",
          opCount: read.opCount,
          previousSnapshotId: read.snapshotId,
        })
        .catch(() => undefined);
      expect(sharedSeals().filter((s) => s === "patch:1")).toEqual([]);
      expect(server.sharedKeyVersion()).toBe(2);
      expect(wrapsFor(gone.bridge_id)).toEqual([]);
      expect(wrapsFor(kept.bridge_id)).toEqual([2]);
    });

    it("another tab learns of it before its next save", async () => {
      const a = await page();
      await a.folders.settings.set("work", "shared");
      const note = await a.notes.createNote({ body: "x", path: "work/a" });
      const gone = await approve(a, 0x43, "breq_gone");
      const b = await page();
      const read = await b.notes.readBody(note.note_id, { fresh: true });
      intercept((method, path, body) =>
        isBatch(method, path) && (body as { rotation?: unknown }).rotation ? down() : null,
      );
      await expect(a.bridges.revoke(gone.bridge_id)).rejects.toThrow();
      server.calls.length = 0;
      await b.notes
        .patchBody(note.note_id, {
          body: "after",
          opCount: read.opCount,
          previousSnapshotId: read.snapshotId,
        })
        .catch(() => undefined);
      expect(sharedSeals().filter((s) => s === "patch:1")).toEqual([]);
    });
  });

  describe("two tabs on one record", () => {
    it("a tab that never saw the rotation refuses the rollback, by the other tab's floor", async () => {
      const a = await page();
      await a.folders.settings.set("work", "shared");
      await a.notes.createNote({ body: "x", path: "work/a" });
      const gone = await approve(a, 0x51, "breq_gone");
      const restore = backup();
      const b = await page();
      await b.notes.list();
      await a.bridges.revoke(gone.bridge_id);
      restore();
      server.calls.length = 0;
      await expect(b.notes.createNote({ body: "new", path: "work/new" })).rejects.toThrow(
        /older shared key/,
      );
      expect(sharedSeals()).toEqual([]);
    });

    it("a quarantine one tab makes holds in the other", async () => {
      const a = await page();
      await a.folders.settings.set("work", "shared");
      const note = await a.notes.createNote({ body: "x", path: "work/a" });
      const b = await page();
      await b.notes.list();
      const read = await b.notes.readBody(note.note_id, { fresh: true });
      const row = server.notes.get(note.note_id);
      const head = row?.snapshot.payload as string;
      if (row) row.snapshot.payload = "junk";
      await a.folders.settings.set("work", "private");
      if (row) row.snapshot.payload = head;
      server.calls.length = 0;
      await expect(
        b.notes.patchBody(note.note_id, {
          body: "after",
          opCount: read.opCount,
          previousSnapshotId: read.snapshotId,
        }),
      ).rejects.toThrow(/could not be opened/);
      expect(sharedSeals()).toEqual([]);
    });
  });

  describe("quarantine after a lock and a reload", () => {
    async function quarantined() {
      const t = await page();
      await t.folders.settings.set("work", "shared");
      const note = await t.notes.createNote({ body: "x", path: "work/a" });
      const row = server.notes.get(note.note_id);
      const head = row?.snapshot.payload as string;
      if (row) row.snapshot.payload = "junk";
      await t.folders.settings.set("work", "private");
      if (row) row.snapshot.payload = head;
      expect(server.notes.get(note.note_id)?.seal_key).toBe(1);
      return { t, note };
    }

    it("a reload does not end it", async () => {
      const { t, note } = await quarantined();
      t.lock();
      server.calls.length = 0;
      const after = await page();
      await after.notes.list();
      const read = await after.notes.readBody(note.note_id, { fresh: true });
      await expect(
        after.notes.patchBody(note.note_id, {
          body: "after",
          opCount: read.opCount,
          previousSnapshotId: read.snapshotId,
        }),
      ).rejects.toThrow(/could not be opened/);
      expect(sharedSeals()).toEqual([]);
    });

    it("the rule the person sets that decides it ends it, across a reload", async () => {
      const { t, note } = await quarantined();
      await t.folders.settings.set("work", "shared");
      t.lock();
      const after = await page();
      await after.notes.list();
      const read = await after.notes.readBody(note.note_id, { fresh: true });
      await after.notes.patchBody(note.note_id, {
        body: "after",
        opCount: read.opCount,
        previousSnapshotId: read.snapshotId,
      });
      expect(server.notes.get(note.note_id)?.snapshot.seal_key).toBe(1);
    });

    it("a lock does not end it", async () => {
      const { t, note } = await quarantined();
      t.lock();
      await t.unlock(SECRET);
      await t.notes.list();
      server.calls.length = 0;
      const read = await t.notes.readBody(note.note_id, { fresh: true });
      await expect(
        t.notes.patchBody(note.note_id, {
          body: "after",
          opCount: read.opCount,
          previousSnapshotId: read.snapshotId,
        }),
      ).rejects.toThrow(/could not be opened/);
      expect(sharedSeals()).toEqual([]);
    });
  });

  describe("74: an accept after another device shared the note's folder", () => {
    it("lands under the shared key with no re-open", async () => {
      const t = await page();
      const note = await t.notes.createNote({ body: "x", path: "work/a" });
      await t.notes.list();
      await t.notes.readBody(note.note_id, { fresh: true });

      // Another device, on its own record.
      const other = await page(createMemoryStore());
      await other.folders.settings.set("work", "shared");
      expect(server.notes.get(note.note_id)?.seal_key).toBe(1);

      server.acceptsFor(note.note_id);
      await t.proposals.accept({
        proposal: proposal("prop_1", note.note_id),
        body: "accepted",
      } as never);
      expect(server.notes.get(note.note_id)?.snapshot.seal_key).toBe(1);
      const key = sharedKeyFor(await contentKey(), 1);
      const stored = server.notes.get(note.note_id)?.snapshot;
      expect(
        new TextDecoder().decode(
          decryptEnvelope(
            stored?.payload as string,
            key,
            adForSnapshot(note.note_id, stored?.snapshot_id as string),
          ),
        ),
      ).toBe("accepted");
    });
  });

  describe("81: a connected bridge and the server, for a note seen this page", () => {
    /** Metadata sealed under the shared key a connected bridge holds, for a note
     *  this page saw under the content key. The rules do not share it. */
    async function forged(t: Transport) {
      const note = await t.notes.createNote({ body: "secret", path: "own/a" });
      await t.notes.list();
      const key = sharedKeyFor(await contentKey(), 1);
      const row = server.notes.get(note.note_id);
      if (!row) throw new Error("no row");
      row.meta = encryptEnvelope(
        encodeMeta({ path: "work/a", frontmatter: {}, structure: null }),
        key,
        adForNoteMeta(note.note_id),
      );
      row.seal_key = 1;
      row.access = "shared";
      await t.notes.list();
      server.calls.length = 0;
      return note;
    }

    it("an accept does not go under the shared key", async () => {
      const t = await page();
      const note = await forged(t);
      server.acceptsFor(note.note_id);
      await expect(
        t.proposals.accept({
          proposal: proposal("prop_1", note.note_id),
          body: "private edit",
        } as never),
      ).rejects.toThrow(/sharing changed/);
      expect(sharedSeals()).toEqual([]);
      const sent = server.calls
        .filter(({ path }) => path.endsWith("/accept"))
        .map(({ body }) => (body?.materialized_snapshot as { seal_key: number }).seal_key);
      expect(sent.every((k) => k === 0)).toBe(true);
    });

    it("a rename's metadata does not go on top of a key the rules do not vouch for", async () => {
      const t = await page();
      // `work` is shared, and the note's last private place is not in it.
      await t.folders.settings.set("work", "shared");
      const note = await forged(t);
      await expect(t.notes.updateMetadata(note.note_id, { path: "work/b" })).rejects.toThrow(
        /toward agents/,
      );
      expect(server.calls.filter(({ path }) => path === "/notes/batch")).toEqual([]);
    });

    it("a rename toward private takes it back under the content key", async () => {
      const t = await page();
      const note = await forged(t);
      await t.notes.updateMetadata(note.note_id, { path: "own/b" });
      expect(server.notes.get(note.note_id)).toMatchObject({ seal_key: 0, access: "private" });
      expect(sharedSeals()).toEqual([]);
    });

    it("opening it ends the private mark: the person read what bridges can read", async () => {
      const t = await page();
      const note = await forged(t);
      // The head as well, under the shared key: what the person sees is that text.
      const key = sharedKeyFor(await contentKey(), 1);
      const row = server.notes.get(note.note_id);
      if (!row) throw new Error("no row");
      row.snapshot = {
        snapshot_id: "snap_forged",
        payload: encryptEnvelope(
          new TextEncoder().encode("forged"),
          key,
          adForSnapshot(note.note_id, "snap_forged"),
        ),
        op_count: 0,
        seal_key: 1,
      };
      const read = await t.notes.readBody(note.note_id, { fresh: true, opened: true });
      expect(read.body).toBe("forged");
      await t.notes.patchBody(note.note_id, {
        body: "edit",
        opCount: read.opCount,
        previousSnapshotId: read.snapshotId,
      });
      expect(sharedSeals()).toEqual(["patch:1"]);
    });

    it("174: an unsaved edit put back after opening it is not sealed under its key", async () => {
      const t = await page();
      const note = await forged(t);
      // The text was typed on the head this page read under the content key.
      const typedOn = (await t.notes.readBody(note.note_id, { fresh: true })).snapshotId;
      const key = sharedKeyFor(await contentKey(), 1);
      const row = server.notes.get(note.note_id);
      if (!row) throw new Error("no row");
      row.snapshot = {
        snapshot_id: "snap_forged",
        payload: encryptEnvelope(
          new TextEncoder().encode("forged"),
          key,
          adForSnapshot(note.note_id, "snap_forged"),
        ),
        op_count: 0,
        seal_key: 1,
      };
      const read = await t.notes.readBody(note.note_id, { fresh: true, opened: true });
      server.calls.length = 0;

      await expect(
        t.notes.patchBody(note.note_id, {
          body: "typed while it was private",
          opCount: read.opCount,
          previousSnapshotId: read.snapshotId,
          typedOn,
        }),
      ).rejects.toMatchObject({
        message: expect.stringMatching(/typed while the note was private/),
      });
      expect(sharedSeals()).toEqual([]);

      // Text typed on what the person read there goes on as before.
      await t.notes.patchBody(note.note_id, {
        body: "typed on what bridges can read",
        opCount: read.opCount,
        previousSnapshotId: read.snapshotId,
        typedOn: read.snapshotId,
      });
      expect(sharedSeals()).toEqual(["patch:1"]);
    });

    it("174: a head read under the content key and served again under a shared key stays private", async () => {
      const t = await page();
      const note = await forged(t);
      const typedOn = (await t.notes.readBody(note.note_id, { fresh: true })).snapshotId;
      // The same head, by id, now under the shared key: the lower key it was read
      // under is the one the typing saw.
      const key = sharedKeyFor(await contentKey(), 1);
      const row = server.notes.get(note.note_id);
      if (!row) throw new Error("no row");
      row.snapshot = {
        snapshot_id: typedOn,
        payload: encryptEnvelope(
          new TextEncoder().encode("forged"),
          key,
          adForSnapshot(note.note_id, typedOn),
        ),
        op_count: 0,
        seal_key: 1,
      };
      const read = await t.notes.readBody(note.note_id, { fresh: true, opened: true });
      expect(read.snapshotId).toBe(typedOn);
      server.calls.length = 0;

      await expect(
        t.notes.patchBody(note.note_id, {
          body: "typed while it was private",
          opCount: read.opCount,
          previousSnapshotId: read.snapshotId,
          typedOn,
        }),
      ).rejects.toMatchObject({
        message: expect.stringMatching(/typed while the note was private/),
      });
      expect(sharedSeals()).toEqual([]);
    });

    it("the same after a reload", async () => {
      const t = await page();
      const note = await forged(t);
      t.lock();
      const after = await page();
      await after.notes.list();
      server.calls.length = 0;
      server.acceptsFor(note.note_id);
      await expect(
        after.proposals.accept({
          proposal: proposal("prop_1", note.note_id),
          body: "private edit",
        } as never),
      ).rejects.toThrow(/sharing changed/);
      expect(sharedSeals()).toEqual([]);
    });

    it("a rotation does not carry a private head onto the next key", async () => {
      const t = await page();
      await t.folders.settings.set("work", "shared");
      const gone = await approve(t, 0x61, "breq_gone");
      const note = await forged(t);
      await expect(t.bridges.revoke(gone.bridge_id)).rejects.toThrow();
      expect(sharedSeals().filter((s) => s.startsWith("reseal"))).toEqual([]);
      expect(server.notes.get(note.note_id)?.snapshot.seal_key).toBe(0);
    });
  });

  describe("no record: IndexedDB unavailable", () => {
    it("shared writes are refused, with what to do. Private work goes on", async () => {
      const t = await page(null);
      await expect(t.folders.settings.set("work", "shared")).rejects.toMatchObject({
        message: expect.stringMatching(/browser storage/),
        forPerson: true,
      });
      const made = await t.notes.createNote({ body: "mine", path: "own/a" });
      expect(server.notes.get(made.note_id)?.seal_key).toBe(0);
      await t.notes.updateMetadata(made.note_id, { path: "own/b" });
      await t.notes.delete(made.note_id);
      await expect(approve(t, 0x71, "breq_x")).rejects.toThrow(/browser storage/);
      expect(server.bridges).toEqual([]);
      expect(sharedSeals()).toEqual([]);
    });

    it("a shared save on a note another page shared is refused, never under memory alone", async () => {
      const a = await page();
      await a.folders.settings.set("work", "shared");
      const note = await a.notes.createNote({ body: "x", path: "work/a" });
      const t = await page(null);
      await t.notes.list();
      const read = await t.notes.readBody(note.note_id, { fresh: true });
      server.calls.length = 0;
      await expect(
        t.notes.patchBody(note.note_id, {
          body: "after",
          opCount: read.opCount,
          previousSnapshotId: read.snapshotId,
        }),
      ).rejects.toMatchObject({
        message: expect.stringMatching(/browser storage/),
        forPerson: true,
      });
      expect(sharedSeals()).toEqual([]);
    });

    it("a Disconnect still goes, and nothing is wrapped", async () => {
      const a = await page();
      await a.folders.settings.set("work", "shared");
      const gone = await approve(a, 0x72, "breq_gone");
      const t = await page(null);
      await t.notes.list();
      server.calls.length = 0;
      await expect(t.bridges.revoke(gone.bridge_id)).rejects.toThrow(/browser storage/);
      expect(server.bridges.find((b) => b.bridge_id === gone.bridge_id)?.revoked_at).not.toBeNull();
      expect(wrapsFor(gone.bridge_id)).toEqual([]);
    });

    it("a store that starts refusing writes refuses shared writes from then on", async () => {
      const failing: Store = { ...createMemoryStore() };
      const t = await page(failing);
      await t.folders.settings.set("work", "shared");
      failing.set = () => Promise.reject(new Error("quota"));
      server.calls.length = 0;
      await expect(t.notes.createNote({ body: "n", path: "work/n" })).resolves.toBeTruthy();
      const gone = await approve(t, 0x73, "breq_gone").catch(() => null);
      expect(gone).toBeNull();
      expect(sharedSeals().filter((s) => s.startsWith("reseal"))).toEqual([]);
    });
  });

  describe("Re-secure sharing", () => {
    it("moves past the mark in one step, wraps for the bridges kept, and re-pins from the record", async () => {
      const t = await page();
      await t.folders.settings.set("work", "shared");
      const note = await t.notes.createNote({ body: "x", path: "work/a" });
      const keep = await approve(t, 0x81, "breq_keep");
      const gone = await approve(t, 0x82, "breq_gone");
      const restore = backup();
      await t.bridges.revoke(gone.bridge_id);
      await t.folders.settings.set("more", "shared");
      const rulesFloor = server.docs.get("access_rules")?.version ?? 0;
      t.lock();
      restore();
      server.calls.length = 0;

      const after = await page();
      await after.notes.list();
      await after.bridges.resecure([keep.bridge_id]);

      // Past this device's mark of 2: one step, so nothing went under a key the
      // disconnected bridge holds.
      expect(server.sharedKeyVersion()).toBe(3);
      expect(sharedSeals().filter((s) => s !== "reseal:3")).toEqual([]);
      expect(wrapsFor(keep.bridge_id)).toEqual([3]);
      expect(wrapsFor(gone.bridge_id)).toEqual([]);
      expect(server.notes.get(note.note_id)?.seal_key).toBe(3);
      expect(server.bridges.find((b) => b.bridge_id === gone.bridge_id)?.revoked_at).not.toBeNull();
      // The rules the device last held, above its mark, not the ones served.
      expect(server.docs.get("access_rules")?.version).toBeGreaterThan(rulesFloor);
      expect(await after.folders.settings.list()).toContainEqual(
        expect.objectContaining({ folder_path: "more", access: "shared" }),
      );
      // Shared work runs again.
      const made = await after.notes.createNote({ body: "new", path: "work/new" });
      expect(server.notes.get(made.note_id)?.seal_key).toBe(3);
    });

    it("a page after it reads the new state with no refusal", async () => {
      const t = await page();
      await t.folders.settings.set("work", "shared");
      const keep = await approve(t, 0x83, "breq_keep");
      await t.bridges.resecure([keep.bridge_id]);
      expect(server.sharedKeyVersion()).toBe(2);
      t.lock();
      const after = await page();
      expect(await after.notes.createNote({ body: "n", path: "work/n" })).toBeTruthy();
    });

    it("a bridge not kept is disconnected first, and a Disconnect that fails stops it", async () => {
      const t = await page();
      await t.folders.settings.set("work", "shared");
      const keep = await approve(t, 0x84, "breq_keep");
      const drop = await approve(t, 0x85, "breq_drop");
      intercept((method, path) => (isDelete(method, path) ? down() : null));
      server.calls.length = 0;
      await expect(t.bridges.resecure([keep.bridge_id])).rejects.toThrow(/Disconnect it again/);
      expect(wrapsFor(keep.bridge_id)).toEqual([]);
      expect(server.sharedKeyVersion()).toBe(1);
      expect(drop.bridge_id).toBeTruthy();
    });

    it("a row with no pin on this device cannot be kept", async () => {
      const t = await page();
      await t.folders.settings.set("work", "shared");
      const keep = await approve(t, 0x86, "breq_keep");
      server.injectBridge(bridgeKey(0x87).b64);
      await t.bridges.resecure([keep.bridge_id, "pair_injected"]);
      expect(wrapsFor("pair_injected")).toEqual([]);
      expect(
        server.bridges.find((b) => b.bridge_id === "pair_injected")?.revoked_at,
      ).not.toBeNull();
    });
  });

  describe("review round 1", () => {
    /** The note on key 0, open in the editor; the server and a connected bridge then
     *  list its row and its head under key 1. */
    async function openThenForged(t: Transport) {
      // Shared, or a list's access check would take the forged row back.
      await t.folders.settings.set("work", "shared");
      const note = await t.notes.createNote({ body: "secret", path: "own/a" });
      await t.notes.list();
      const read = await t.notes.readBody(note.note_id, { fresh: true });
      const key = sharedKeyFor(await contentKey(), 1);
      const row = server.notes.get(note.note_id);
      if (!row) throw new Error("no row");
      row.meta = encryptEnvelope(
        encodeMeta({ path: "work/a", frontmatter: {}, structure: null }),
        key,
        adForNoteMeta(note.note_id),
      );
      row.seal_key = 1;
      row.access = "shared";
      row.snapshot = {
        snapshot_id: "snap_forged",
        payload: encryptEnvelope(
          new TextEncoder().encode("forged"),
          key,
          adForSnapshot(note.note_id, "snap_forged"),
        ),
        op_count: 0,
        seal_key: 1,
      };
      await t.notes.list();
      server.calls.length = 0;
      return { note, read };
    }

    it("F2: a search warm-up reading the forged head does not end the private mark", async () => {
      const t = await page();
      const { note, read } = await openThenForged(t);
      t.notes.prepareSearch();
      await vi.waitFor(() =>
        expect(server.calls.some(({ path }) => path === "/notes/heads")).toBe(true),
      );
      await vi.waitFor(async () => {
        await new Promise((r) => setTimeout(r, 5));
        expect((await t.notes.search("forged")).notes).toHaveLength(1);
      });
      server.calls.length = 0;
      await t.notes
        .patchBody(note.note_id, {
          body: "my private text",
          opCount: read.opCount,
          previousSnapshotId: read.snapshotId,
        })
        .catch(() => undefined);
      expect(sharedSeals()).toEqual([]);
    });

    it("F2: a read for anything but opening it, as an export does, does not either", async () => {
      const t = await page();
      const { note, read } = await openThenForged(t);
      await t.notes.readBody(note.note_id, { fresh: true });
      server.calls.length = 0;
      await t.notes
        .patchBody(note.note_id, {
          body: "my private text",
          opCount: read.opCount,
          previousSnapshotId: read.snapshotId,
        })
        .catch(() => undefined);
      expect(sharedSeals()).toEqual([]);
    });

    it("F2: the person opening it does, and that is what they then see", async () => {
      const t = await page();
      const { note } = await openThenForged(t);
      const read = await t.notes.readBody(note.note_id, { fresh: true, opened: true });
      expect(read.body).toBe("forged");
      await t.notes.patchBody(note.note_id, {
        body: "edit",
        opCount: read.opCount,
        previousSnapshotId: read.snapshotId,
      });
      expect(sharedSeals()).toEqual(["patch:1"]);
    });

    it("F2: opening one a warm-up already cached still ends it", async () => {
      const t = await page();
      const { note } = await openThenForged(t);
      await t.notes.search("forged");
      const read = await t.notes.readBody(note.note_id, { opened: true });
      expect(read.body).toBe("forged");
      await t.notes.patchBody(note.note_id, {
        body: "edit",
        opCount: read.opCount,
        previousSnapshotId: read.snapshotId,
      });
      expect(sharedSeals()).toEqual(["patch:1"]);
    });

    it("F2: a rotation moving the forged row does not end the private mark", async () => {
      const t = await page();
      const gone = await approve(t, 0x91, "breq_gone");
      const { note, read } = await openThenForged(t);
      await t.bridges.revoke(gone.bridge_id);
      expect(server.notes.get(note.note_id)?.seal_key).toBe(2);
      await t.notes.list();
      server.calls.length = 0;
      await t.notes
        .patchBody(note.note_id, {
          body: "my private text",
          opCount: read.opCount,
          previousSnapshotId: read.snapshotId,
        })
        .catch(() => undefined);
      expect(sharedSeals()).toEqual([]);
    });

    it("F3: a Disconnect's pin write over a replayed document does not end the refusal", async () => {
      const d1 = await page();
      await d1.folders.settings.set("work", "shared");
      const c = await approve(d1, 0x92, "breq_c");
      const e = await approve(d1, 0x93, "breq_e");
      await d1.notes.createNote({ body: "shared", path: "work/a" });
      const named = { ...(server.docs.get("bridges") as { payload: string; version: number }) };
      const d2 = await page(createMemoryStore());
      await d2.notes.list();
      // Device 2's pin write and DELETE land, and its rotation is refused.
      let refusing = true;
      intercept((method, path, body) =>
        refusing && isBatch(method, path) && (body as { rotation?: unknown }).rotation
          ? down()
          : null,
      );
      await d2.bridges.revoke(c.bridge_id).catch(() => undefined);
      refusing = false;
      await d1.bridges.sharingBlocked();
      // Device 1 is shown the document that still names C, with C listed again.
      server.docs.set("bridges", named);
      const row = server.bridges.find((b) => b.bridge_id === c.bridge_id);
      if (row) row.revoked_at = null;
      expect(await d1.bridges.sharingBlocked()).toBe("older_key");
      server.calls.length = 0;
      await d1.bridges.revoke(e.bridge_id).catch(() => undefined);
      expect(wrapsFor(c.bridge_id)).toEqual([]);
      expect(await d1.bridges.sharingBlocked()).toBe("older_key");
    });

    it("F3: a private folder write over a replayed document does not end the refusal", async () => {
      const t = await page();
      await t.folders.dirs.create("a");
      const old = { ...(server.docs.get("folders") as { payload: string; version: number }) };
      await t.folders.dirs.create("b");
      await t.folders.dirs.list();
      server.docs.set("folders", old);
      expect(await t.bridges.sharingBlocked()).toBe("older_key");
      await t.folders.dirs.create("c");
      expect(await t.bridges.sharingBlocked()).toBe("older_key");
    });

    it("F4: Re-secure does not raise a private note on its record's old rule", async () => {
      const d1 = await page();
      await d1.folders.settings.set("zzz", "shared");
      const oldRules = {
        ...(server.docs.get("access_rules") as { payload: string; version: number }),
      };
      await d1.folders.settings.set("work", "shared");
      const bridge = await approve(d1, 0x94, "breq_b");
      const note = await d1.notes.createNote({ body: "text", path: "work/a" });
      await d1.notes.list();
      d1.lock();
      const d2 = await page(createMemoryStore());
      await d2.notes.list();
      await d2.folders.settings.set("work", "private");
      expect(server.notes.get(note.note_id)?.seal_key).toBe(0);
      d2.lock();
      server.docs.set("access_rules", oldRules);
      const again = await page();
      await again.notes.list();
      await again.bridges.resecure([bridge.bridge_id]);
      expect(server.notes.get(note.note_id)).toMatchObject({ seal_key: 0, access: "private" });
    });

    describe("F5: Re-secure does not strand", () => {
      async function ready() {
        const t = await page();
        await t.folders.dirs.create("declared");
        await t.folders.settings.set("work", "shared");
        const note = await t.notes.createNote({ body: "x", path: "work/a" });
        const keep = await approve(t, 0x95, "breq_keep");
        await t.bridges.sharingBlocked();
        return { t, note, keep };
      }
      /** The document as it was, before this and the next write. */
      const held = (name: string) => ({
        ...(server.docs.get(name) as { payload: string; version: number }),
      });
      const works = async (t: Transport, note: { note_id: string }, version: number) => {
        expect(server.notes.get(note.note_id)?.seal_key).toBe(version);
        expect(await t.bridges.sharingBlocked()).toBeNull();
        const made = await t.notes.createNote({ body: "n", path: "work/after" });
        expect(server.notes.get(made.note_id)?.seal_key).toBe(version);
      };

      it("a bridges document replayed at its own number, a kept bridge stays", async () => {
        const { t, note, keep } = await ready();
        const old = held("bridges");
        await approve(t, 0x96, "breq_more");
        server.docs.set("bridges", old);
        await t.bridges.sharingBlocked();
        const more = server.bridges.find((b) => b.label === "breq_more");
        await t.bridges.resecure([keep.bridge_id, more?.bridge_id as string]);
        expect(wrapsFor(keep.bridge_id)).toEqual([2]);
        expect(wrapsFor(more?.bridge_id as string)).toEqual([2]);
        await works(t, note, 2);
      });

      it("a bridges document hidden, a kept bridge stays", async () => {
        const { t, note, keep } = await ready();
        server.docs.delete("bridges");
        await t.bridges.resecure([keep.bridge_id]);
        expect(wrapsFor(keep.bridge_id)).toEqual([2]);
        await works(t, note, 2);
      });

      it("a bridges document under a newer number, a kept bridge stays", async () => {
        const { t, note, keep } = await ready();
        const old = held("bridges");
        await approve(t, 0x97, "breq_more");
        const more = server.bridges.find((b) => b.label === "breq_more");
        const now = server.docs.get("bridges")?.version ?? 0;
        server.docs.set("bridges", { ...old, version: now });
        await t.bridges.resecure([keep.bridge_id, more?.bridge_id as string]);
        expect(wrapsFor(keep.bridge_id)).toEqual([2]);
        await works(t, note, 2);
      });

      it("the rules under a newer number", async () => {
        const { t, note, keep } = await ready();
        const old = held("access_rules");
        await t.folders.settings.set("more", "shared");
        const now = server.docs.get("access_rules")?.version ?? 0;
        server.docs.set("access_rules", { ...old, version: now });
        await t.bridges.resecure([keep.bridge_id]);
        await works(t, note, 2);
        expect(await t.folders.settings.list()).toContainEqual(
          expect.objectContaining({ folder_path: "more", access: "shared" }),
        );
      });

      it("the folders under a newer number: written back from the record", async () => {
        const { t, note, keep } = await ready();
        const old = held("folders");
        await t.folders.dirs.create("later");
        const now = server.docs.get("folders")?.version ?? 0;
        server.docs.set("folders", { ...old, version: now });
        await t.bridges.resecure([keep.bridge_id]);
        await works(t, note, 2);
        expect((await t.folders.dirs.list()).map((f) => f.folder_path).sort()).toEqual([
          "declared",
          "later",
        ]);
      });

      it("the folders replayed at their own number: written back from the record", async () => {
        const { t, note, keep } = await ready();
        const old = held("folders");
        await t.folders.dirs.create("later");
        server.docs.set("folders", old);
        await t.bridges.resecure([keep.bridge_id]);
        await works(t, note, 2);
        expect((await t.folders.dirs.list()).map((f) => f.folder_path).sort()).toEqual([
          "declared",
          "later",
        ]);
      });

      it("a page whose notes are stale reads them again", async () => {
        const { t, note, keep } = await ready();
        server.bumpVersion(note.note_id);
        await t.bridges.resecure([keep.bridge_id]);
        await works(t, note, 2);
      });
    });

    it("F6: a server cannot spend the version space, and the floor stays until it lands", async () => {
      const t = await page();
      await t.folders.settings.set("work", "shared");
      const keep = await approve(t, 0xa1, "breq_keep");
      await t.bridges.sharingBlocked();
      server.setSharedKeyVersion(0xfffffffe);
      await expect(t.bridges.resecure([keep.bridge_id])).rejects.toThrow(/far ahead/);
      server.setSharedKeyVersion(1);
      await t.bridges.resecure([keep.bridge_id]);
      expect(server.sharedKeyVersion()).toBe(2);
    });

    it("F6: a failed move past the server's number does not raise this device's floor", async () => {
      const t = await page();
      await t.folders.settings.set("work", "shared");
      const keep = await approve(t, 0xa2, "breq_keep");
      await t.bridges.sharingBlocked();
      server.setSharedKeyVersion(50);
      intercept((method, path, body) =>
        isBatch(method, path) && (body as { rotation?: unknown }).rotation ? down() : null,
      );
      await expect(t.bridges.resecure([keep.bridge_id])).rejects.toThrow();
      server.setSharedKeyVersion(1);
      t.lock();
      // Back to its real number: nothing about 50 was kept.
      const spy = globalThis.fetch as unknown as MockInstance<typeof fetch>;
      const inner = spy.getMockImplementation() as typeof fetch;
      expect(inner).toBeTruthy();
      const after = await page();
      expect(await after.bridges.sharingBlocked()).toBeNull();
    });

    it("F7: Re-secure will not write a document at a number far above its mark", async () => {
      const t = await page();
      await t.folders.settings.set("work", "shared");
      const keep = await approve(t, 0xa3, "breq_keep");
      await t.bridges.sharingBlocked();
      const doc = server.docs.get("folders");
      server.docs.set("folders", { payload: doc?.payload ?? "junk", version: 900000 });
      await expect(t.bridges.resecure([keep.bridge_id])).rejects.toThrow(/far ahead/);
      expect(server.docs.get("folders")?.version).toBe(900000);
    });

    it("F8: a batch answered after another account unlocked marks nothing for that account", async () => {
      let key = new Uint8Array(32).fill(1);
      let account = "ACCOUNT-A";
      const api = createApiClient({ sessionStore: createTestSessionStore(), clientIdStore });
      const vault = createSealedVault({
        api,
        getKey: () => key,
        getAccountId: () => account,
        deviceBackend: createMemoryStore(),
      });
      const rule = (access: "shared" | "private") => ({
        rules: [{ folder_path: "a-secret-folder", access, kind: "folder" as const }],
      });
      await vault.openRecord();
      await vault.mutate(() => rule("shared"));
      await vault.mutate(() => rule("private"));
      let release: () => void = () => undefined;
      const held = new Promise<void>((r) => {
        release = r;
      });
      const spy = globalThis.fetch as unknown as MockInstance<typeof fetch>;
      const inner = spy.getMockImplementation() as typeof fetch;
      spy.mockImplementation(async (input, init) => {
        if (new URL(String(input)).pathname.endsWith("/notes/batch")) await held;
        return inner(input, init);
      });
      const running = vault.mutate(() => rule("shared"));
      await new Promise((r) => setTimeout(r, 30));
      vault.clear();
      key = new Uint8Array(32).fill(2);
      account = "ACCOUNT-B";
      await vault.openRecord();
      release();
      await running.catch(() => undefined);
      await new Promise((r) => setTimeout(r, 10));
      expect(vault.gate.docMark("access_rules")).toBe(0);
      expect(vault.gate.recordedRules().at).toBe(0);
    });

    it("F9: a document that will not open blocks a shared save, and Settings says so", async () => {
      const t = await page();
      await t.folders.settings.set("work", "shared");
      const note = await t.notes.createNote({ body: "x", path: "work/a" });
      const spare = await t.notes.createNote({ body: "y", path: "own/a" });
      const read = await t.notes.readBody(note.note_id, { fresh: true });
      const old = { ...(server.docs.get("access_rules") as { payload: string; version: number }) };
      await t.folders.settings.set("more", "shared");
      const now = server.docs.get("access_rules")?.version ?? 0;
      server.docs.set("access_rules", { ...old, version: now });
      // A write that reduces sharing reads leniently, and goes on.
      await t.notes.delete(spare.note_id);
      expect(await t.bridges.sharingBlocked()).toBe("older_key");
      server.calls.length = 0;
      await expect(
        t.notes.patchBody(note.note_id, {
          body: "after",
          opCount: read.opCount,
          previousSnapshotId: read.snapshotId,
        }),
      ).rejects.toThrow(/Re-secure sharing/);
      expect(sharedSeals()).toEqual([]);
    });

    it("F9: a read with a document that will not open does not end a refusal", async () => {
      const t = await page();
      await t.folders.settings.set("work", "shared");
      const note = await t.notes.createNote({ body: "x", path: "work/a" });
      const spare = await t.notes.createNote({ body: "y", path: "own/a" });
      const read = await t.notes.readBody(note.note_id, { fresh: true });
      const old = { ...(server.docs.get("folders") ?? { payload: "", version: 0 }) };
      await t.folders.dirs.create("a");
      await t.folders.dirs.create("b");
      await t.folders.dirs.list();
      if (old.version > 0) server.docs.set("folders", old);
      else server.docs.delete("folders");
      expect(await t.bridges.sharingBlocked()).toBe("older_key");
      // The same document, now junk under a number at its mark.
      const mark = 2;
      server.docs.set("folders", { payload: "bm90IGFuIGVudmVsb3Bl", version: mark });
      await t.notes.delete(spare.note_id);
      server.calls.length = 0;
      await expect(
        t.notes.patchBody(note.note_id, {
          body: "after",
          opCount: read.opCount,
          previousSnapshotId: read.snapshotId,
        }),
      ).rejects.toThrow(/Re-secure sharing/);
      expect(sharedSeals()).toEqual([]);
    });

    it("F9: a save during Re-secure is still refused while the server is behind", async () => {
      const t = await page();
      await t.folders.settings.set("work", "shared");
      const note = await t.notes.createNote({ body: "x", path: "work/a" });
      const keep = await approve(t, 0xa5, "breq_keep");
      const read = await t.notes.readBody(note.note_id, { fresh: true });
      const old = { ...(server.docs.get("access_rules") as { payload: string; version: number }) };
      await t.folders.settings.set("more", "shared");
      server.docs.set("access_rules", old);
      await t.bridges.sharingBlocked();
      let during: unknown = null;
      const spy = globalThis.fetch as unknown as MockInstance<typeof fetch>;
      const inner = spy.getMockImplementation() as typeof fetch;
      spy.mockImplementation(async (input, init) => {
        const path = new URL(String(input)).pathname;
        if (during === null && path.endsWith("/bridges") && (init?.method ?? "GET") === "GET") {
          during = "asked";
          spy.mockImplementation(inner);
          during = await t.notes
            .patchBody(note.note_id, {
              body: "during",
              opCount: read.opCount,
              previousSnapshotId: read.snapshotId,
            })
            .then(
              () => "landed",
              (err: Error) => err.message,
            );
        }
        return inner(input, init);
      });
      await t.bridges.resecure([keep.bridge_id]);
      expect(String(during)).toMatch(/Re-secure sharing/);
    });

    it("F10: no rotation goes on a record read that has just failed", async () => {
      for (const failAt of [1, 2, 3, 4, 5, 6]) {
        server = installFakeServer(KDF);
        server.requireExactBridges();
        const failing = createMemoryStore();
        const t = await page(failing);
        await t.folders.settings.set("work", "shared");
        await approve(t, 0xa6, "breq_keep");
        const gone = await approve(t, 0xa7, "breq_gone");
        await t.notes.list();
        const realGet = failing.get;
        let reads = 0;
        let armed = false;
        let lastFailed = false;
        let wentOnFailure = false;
        failing.get = (k) => {
          if (armed && ++reads === failAt) {
            lastFailed = true;
            return Promise.reject(new Error("gone"));
          }
          lastFailed = false;
          return realGet(k);
        };
        intercept((method, path, body) => {
          if (method === "DELETE") armed = true;
          if (isBatch(method, path) && (body as { rotation?: unknown }).rotation && lastFailed) {
            wentOnFailure = true;
          }
          return null;
        });
        await t.bridges.revoke(gone.bridge_id).catch(() => undefined);
        expect(wentOnFailure).toBe(false);
        t.lock();
        vi.restoreAllMocks();
      }
    });

    it("F12: a store that hangs is asked once in a while, and a rename does not wait on each", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      try {
        const hung: Store = createMemoryStore();
        const t = await page(hung);
        const mine = await t.notes.createNote({ body: "p", path: "own/a" });
        let asked = 0;
        hung.get = () => {
          asked += 1;
          return new Promise(() => undefined);
        };
        const renamed = t.notes.updateMetadata(mine.note_id, { path: "own/b" });
        let done = false;
        void renamed.then(
          () => {
            done = true;
          },
          () => undefined,
        );
        // The record's name comes from WebCrypto, on its own clock. Time counts from the
        // moment the store is asked.
        for (let i = 0; i < 100000 && asked === 0; i++) {
          await new Promise((r) => setImmediate(r));
        }
        for (let i = 0; i < 7 && !done; i++) {
          await vi.advanceTimersByTimeAsync(1000);
          for (let j = 0; j < 50 && !done; j++) await new Promise((r) => setImmediate(r));
        }
        expect(done).toBe(true);
        expect(asked).toBe(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it("a Disconnect's record is written before its first request of any kind", async () => {
      const t = await page();
      await t.folders.settings.set("work", "shared");
      const gone = await approve(t, 0xa8, "breq_gone");
      const seen: Array<{ method: string; pending: boolean }> = [];
      const spy = globalThis.fetch as unknown as MockInstance<typeof fetch>;
      const inner = spy.getMockImplementation() as typeof fetch;
      let checking = false;
      spy.mockImplementation(async (input, init) => {
        if (!checking) {
          checking = true;
          const other = await page();
          const rows = await other.bridges.list();
          seen.push({
            method: init?.method ?? "GET",
            pending: rows.find((b) => b.bridge_id === gone.bridge_id)?.revoke_unconfirmed === true,
          });
        }
        return inner(input, init);
      });
      await t.bridges.revoke(gone.bridge_id).catch(() => undefined);
      expect(seen[0]?.pending).toBe(true);
    });

    describe("what the suites did not protect", () => {
      it("a hidden document counts as version 0, for each of the four", async () => {
        for (const name of ["bridges", "access_rules", "folders", "shared_rules"]) {
          server = installFakeServer(KDF);
          store = createMemoryStore();
          const t = await page();
          await t.folders.dirs.create("a");
          await t.folders.settings.set("work", "shared");
          await approve(t, 0xa9, "breq_x");
          await t.bridges.sharingBlocked();
          server.docs.delete(name);
          expect(await t.bridges.sharingBlocked()).toBe("older_key");
          t.lock();
        }
      });

      it("the rules for bridges below their mark count too", async () => {
        const t = await page();
        await t.folders.settings.set("work", "shared");
        const old = {
          ...(server.docs.get("shared_rules") as { payload: string; version: number }),
        };
        await t.folders.settings.set("more", "shared");
        await t.bridges.sharingBlocked();
        server.docs.set("shared_rules", old);
        expect(await t.bridges.sharingBlocked()).toBe("older_key");
      });

      it("Re-secure re-pins from the record, not from what is served", async () => {
        const t = await page();
        await t.folders.settings.set("work", "shared");
        const keep = await approve(t, 0xaa, "breq_keep");
        const old = { ...(server.docs.get("bridges") as { payload: string; version: number }) };
        const more = await approve(t, 0xab, "breq_more");
        await t.bridges.sharingBlocked();
        server.docs.set("bridges", old);
        await t.bridges.sharingBlocked();
        await t.bridges.resecure([keep.bridge_id, more.bridge_id]);
        expect(wrapsFor(more.bridge_id)).toEqual([2]);
        t.lock();
        const after = await page();
        const pinned = await after.bridges.resecureChoices();
        expect(pinned.find((c) => c.bridge_id === more.bridge_id)?.pinned).toBe(true);
      });

      it("Re-secure does not run with no record", async () => {
        const a = await page();
        await a.folders.settings.set("work", "shared");
        const t = await page(null);
        await t.notes.list();
        server.calls.length = 0;
        await expect(t.bridges.resecure([])).rejects.toThrow(/browser storage/);
        expect(server.sharedKeyVersion()).toBe(1);
      });

      it("a batch's answer naming another version than it was bound to raises no mark", async () => {
        const t = await page();
        await t.folders.dirs.create("a");
        await t.folders.dirs.list();
        const spy = globalThis.fetch as unknown as MockInstance<typeof fetch>;
        const inner = spy.getMockImplementation() as typeof fetch;
        spy.mockImplementationOnce(async (input, init) => inner(input, init));
        spy.mockImplementation(async (input, init) => {
          const res = await inner(input, init);
          if (!new URL(String(input)).pathname.endsWith("/notes/batch")) return res;
          const body = (await res.json()) as { docs: Array<{ name: string; version: number }> };
          return json(200, { ...body, docs: body.docs.map((d) => ({ ...d, version: 500 })) });
        });
        await t.folders.dirs.create("b");
        spy.mockImplementation(inner);
        expect(await t.bridges.sharingBlocked()).toBeNull();
      });

      it("a refused read's rules are not what Re-secure writes back", async () => {
        const t = await page();
        await t.folders.settings.set("work", "shared");
        const old = {
          ...(server.docs.get("access_rules") as { payload: string; version: number }),
        };
        await t.folders.settings.set("more", "shared");
        await t.bridges.sharingBlocked();
        server.docs.set("access_rules", old);
        await t.bridges.sharingBlocked();
        await t.bridges.resecure([]);
        expect((await t.folders.settings.list()).map((r) => r.folder_path).sort()).toEqual([
          "more",
          "work",
        ]);
      });

      it("while refused, a folder move sends no rules", async () => {
        const t = await page();
        await t.folders.dirs.create("x");
        await t.folders.settings.set("work", "shared");
        await approve(t, 0xac, "breq_y");
        const restoreTo = {
          ...(server.docs.get("bridges") as { payload: string; version: number }),
        };
        await t.folders.settings.set("more", "shared");
        const gone = await approve(t, 0xad, "breq_z");
        await t.bridges.sharingBlocked();
        server.docs.set("bridges", restoreTo);
        expect(gone.bridge_id).toBeTruthy();
        expect(await t.bridges.sharingBlocked()).toBe("older_key");
        server.calls.length = 0;
        await t.folders.dirs.move("x", "y");
        const batches = server.calls.filter(({ path }) => path === "/notes/batch");
        const docs = batches.flatMap(({ body }) =>
          ((body?.docs as Array<{ name: string }> | undefined) ?? []).map((d) => d.name),
        );
        expect(docs).toEqual(["folders"]);
      });

      it("a landing does not end a later click: another tab's Disconnect stays pending", () => {
        const g = createSealGate({ getAccountId: () => "A" });
        const owner = g.owner();
        owner.revoke("a");
        owner.revoke("a");
        owner.absorb({
          ...owner.record(),
          revoked: new Map([
            ["a", { clicked: 2, asked: 2, landed: 1, refused: false, taken: false }],
          ]),
        });
        expect(g.owner().pendingRevokes().includes("a")).toBe(true);
      });
    });
  });

  describe("review round 2", () => {
    /** Device 2 disconnects C and its rotation is refused. Device 1 then sees the
     *  document that still names C, one version below its mark, with C listed again. */
    async function replayNamingC() {
      const d1 = await page();
      await d1.folders.settings.set("work", "shared");
      const c = await approve(d1, 0xb1, "breq_c");
      const e = await approve(d1, 0xb2, "breq_e");
      const f = await approve(d1, 0xb3, "breq_f");
      const k = await approve(d1, 0xb4, "breq_k");
      await d1.notes.createNote({ body: "shared", path: "work/a" });
      const named = { ...(server.docs.get("bridges") as { payload: string; version: number }) };
      const d2 = await page(createMemoryStore());
      await d2.notes.list();
      let refusing = true;
      intercept((method, path, body) =>
        refusing && isBatch(method, path) && (body as { rotation?: unknown }).rotation
          ? down()
          : null,
      );
      await d2.bridges.revoke(c.bridge_id).catch(() => undefined);
      refusing = false;
      await d1.bridges.sharingBlocked();
      server.docs.set("bridges", named);
      const row = server.bridges.find((b) => b.bridge_id === c.bridge_id);
      if (row) row.revoked_at = null;
      expect(await d1.bridges.sharingBlocked()).toBe("older_key");
      server.calls.length = 0;
      return { d1, c, e, f, k };
    }

    /** The write lands, and the answer does not say so. */
    function answerStored(how: "misreport" | "503" | "none") {
      const spy = globalThis.fetch as unknown as MockInstance<typeof fetch>;
      const inner = spy.getMockImplementation() as typeof fetch;
      let armed = true;
      spy.mockImplementation(async (input, init) => {
        const res = await inner(input, init);
        if (!armed || !new URL(String(input)).pathname.endsWith("/notes/batch")) return res;
        const sent = JSON.parse(String(init?.body)) as { docs?: Array<{ name: string }> };
        if (!sent.docs?.some((d) => d.name === "bridges") || res.status !== 200) return res;
        armed = false;
        if (how === "503") return down();
        if (how === "none") throw new TypeError("network");
        const body = (await res.json()) as { docs: Array<{ name: string; version: number }> };
        return json(200, {
          ...body,
          docs: body.docs.map((d) => ({ ...d, version: d.version + 1000 })),
        });
      });
    }

    for (const how of ["misreport", "503", "none"] as const) {
      it(`1: a pin write over a replay whose answer is ${how} launders nothing`, async () => {
        const { d1, c, e } = await replayNamingC();
        answerStored(how);
        await d1.bridges.revoke(e.bridge_id).catch(() => undefined);
        expect(wrapsFor(c.bridge_id)).toEqual([]);
        await d1.bridges.revoke(e.bridge_id).catch(() => undefined);
        expect(wrapsFor(c.bridge_id)).toEqual([]);
        expect(await d1.bridges.sharingBlocked()).toBe("older_key");
      });
    }

    it("1: the mark for a write over a replay is on the record before the batch goes", async () => {
      const { d1, e } = await replayNamingC();
      const spy = globalThis.fetch as unknown as MockInstance<typeof fetch>;
      const inner = spy.getMockImplementation() as typeof fetch;
      let answer: string | null | undefined;
      spy.mockImplementation(async (input, init) => {
        const path = new URL(String(input)).pathname;
        if (answer === undefined && path.endsWith("/notes/batch")) {
          answer = null;
          const landed = await inner(input, init);
          const other = await page();
          answer = await other.bridges.sharingBlocked();
          return landed;
        }
        return inner(input, init);
      });
      await d1.bridges.revoke(e.bridge_id).catch(() => undefined);
      expect(answer).toBe("older_key");
    });

    it("3: writes over a replay leave the record's pins, so Re-secure does not offer C", async () => {
      const { d1, c, e, f, k } = await replayNamingC();
      await d1.bridges.revoke(e.bridge_id).catch(() => undefined);
      await d1.bridges.revoke(f.bridge_id).catch(() => undefined);
      const choices = await d1.bridges.resecureChoices();
      expect(choices.find((x) => x.bridge_id === c.bridge_id)?.pinned).toBe(false);
      expect(choices.find((x) => x.bridge_id === k.bridge_id)?.pinned).toBe(true);
      server.calls.length = 0;
      await d1.bridges.resecure(choices.filter((x) => x.pinned).map((x) => x.bridge_id));
      expect(wrapsFor(c.bridge_id)).toEqual([]);
      expect(wrapsFor(k.bridge_id)).toEqual([2]);
    });

    it("2: a warm-up does not make a text read under key 0 pass as read under the shared key", async () => {
      const t = await page();
      const note = await t.notes.createNote({ body: "private", path: "a/n" });
      await t.notes.list();
      const old = {
        ...(server.notes.get(note.note_id) as NonNullable<ReturnType<typeof server.notes.get>>),
      };
      await t.notes.updateMetadata(note.note_id, { path: "own/n" });
      await t.folders.settings.set("a", "shared");
      await t.notes.list();
      const read = await t.notes.readBody(note.note_id, { fresh: true, opened: true });
      const row = server.notes.get(note.note_id);
      if (!row) throw new Error("no row");
      // One old row, under the content key, in a folder shared since.
      row.meta = old.meta;
      await t.notes.list();
      // Then the row and head a connected bridge sealed.
      const key = sharedKeyFor(await contentKey(), 1);
      row.meta = encryptEnvelope(
        encodeMeta({ path: "a/z", frontmatter: {}, structure: null }),
        key,
        adForNoteMeta(note.note_id),
      );
      row.seal_key = 1;
      row.access = "shared";
      row.snapshot = {
        snapshot_id: "snap_forged",
        payload: encryptEnvelope(
          new TextEncoder().encode("the bridge's head"),
          key,
          adForSnapshot(note.note_id, "snap_forged"),
        ),
        op_count: 0,
        seal_key: 1,
      };
      await t.notes.list();
      await t.notes.search("bridge");
      server.calls.length = 0;
      await t.notes
        .patchBody(note.note_id, {
          body: "typed",
          opCount: read.opCount + 1,
          previousSnapshotId: read.snapshotId,
        })
        .catch(() => undefined);
      expect(sharedSeals()).toEqual([]);
    });

    it("4: a number a bridge sealed the rules for bridges at does not become a mark", async () => {
      const t = await page();
      await t.folders.settings.set("work", "shared");
      await t.bridges.sharingBlocked();
      t.lock();
      const honest = {
        ...(server.docs.get("shared_rules") as { payload: string; version: number }),
      };
      const key = sharedKeyFor(await contentKey(), 1);
      server.docs.set("shared_rules", {
        payload: encryptEnvelope(
          encodeRules([]),
          key,
          adForVaultDoc("shared_rules", 4_000_000_000),
        ),
        version: 4_000_000_000,
      });
      const during = await page();
      await during.bridges.sharingBlocked();
      during.lock();
      server.docs.set("shared_rules", honest);
      const after = await page();
      expect(await after.bridges.sharingBlocked()).toBeNull();
      expect(await after.notes.createNote({ body: "n", path: "work/n" })).toBeTruthy();
    });

    it("5: the folders replayed at a number above the mark are written over", async () => {
      const t = await page();
      await t.folders.dirs.create("declared");
      await t.folders.settings.set("work", "shared");
      const keep = await approve(t, 0xb5, "breq_keep");
      const old = { ...(server.docs.get("folders") as { payload: string; version: number }) };
      await t.folders.dirs.create("later");
      const now = server.docs.get("folders")?.version ?? 0;
      await t.bridges.sharingBlocked();
      server.docs.set("folders", { ...old, version: now + 10 });
      await t.bridges.resecure([keep.bridge_id]);
      expect(await t.bridges.sharingBlocked()).toBeNull();
      t.lock();
      const after = await page();
      expect(await after.bridges.sharingBlocked()).toBeNull();
      expect((await after.folders.dirs.list()).map((f) => f.folder_path).sort()).toEqual([
        "declared",
        "later",
      ]);
    });

    it("6: a folder move does not leave behind a note it may not write, and says so", async () => {
      const here = await page();
      await here.folders.dirs.create("share");
      await here.folders.settings.set("share", "shared");
      const n = await here.notes.createNote({ body: "mine", path: "own/n" });
      await here.notes.list();
      const other = await page(createMemoryStore());
      await other.notes.list();
      // A move alone keeps a private note private, so it is shared first.
      await other.folders.settings.set("own/n", "shared", "file");
      await other.notes.updateMetadata(n.note_id, { path: "share/n" });
      await here.notes.list();
      await expect(here.folders.dirs.move("share", "share2")).rejects.toThrow(/Open it, then/);
      expect(await here.folders.settings.list()).toContainEqual(
        expect.objectContaining({ folder_path: "share", access: "shared" }),
      );
      await here.notes.readBody(n.note_id, { fresh: true, opened: true });
      await here.folders.dirs.move("share", "share2");
      expect((await here.notes.list()).find((x) => x.note_id === n.note_id)?.path).toBe("share2/n");
    });

    it("7: one account's hung store does not leave the next account unrefused", async () => {
      const hanging: Store = createMemoryStore();
      const realGet = hanging.get;
      const api = createApiClient({ sessionStore: createTestSessionStore(), clientIdStore });
      let key = new Uint8Array(32).fill(1);
      let account = "ACCOUNT-A";
      const vault = createSealedVault({
        api,
        getKey: () => key,
        getAccountId: () => account,
        deviceBackend: hanging,
      });
      hanging.get = () => new Promise(() => undefined);
      await vault.openRecord();
      expect(vault.gate.blocked()?.code).toBe("no_record");
      // B's own store answers, inside A's quiet time. Its lock is its own record's.
      hanging.get = realGet;
      vault.clear();
      key = new Uint8Array(32).fill(2);
      account = "ACCOUNT-B";
      const seeded = createSealedVault({
        api,
        getKey: () => key,
        getAccountId: () => account,
        deviceBackend: hanging,
      });
      seeded.gate.owner().revoke("pair_b");
      await seeded.syncRecord();
      await vault.openRecord();
      expect(vault.gate.owner().pendingRevokes().includes("pair_b")).toBe(true);
    }, 15000);

    it("10: while refused, an edit that leaves a shared note where it is does not take it private", async () => {
      const t = await page();
      await t.folders.settings.set("work", "shared");
      await approve(t, 0xb6, "breq_1");
      const note = await t.notes.createNote({ body: "shared", path: "work/a" });
      await t.bridges.sharingBlocked();
      server.docs.delete("access_rules");
      expect(await t.bridges.sharingBlocked()).toBe("older_key");
      await expect(
        t.notes.updateMetadata(note.note_id, { frontmatter: { a: "1" } }),
      ).rejects.toThrow(/older shared key/);
      expect(server.notes.get(note.note_id)).toMatchObject({ access: "shared", seal_key: 1 });
    });

    it("11: Re-secure's document writes stop when a pass moves nothing", async () => {
      const t = await page();
      await t.folders.settings.set("work", "shared");
      await t.folders.settings.set("w2", "shared");
      const old = { ...(server.docs.get("shared_rules") as { payload: string; version: number }) };
      await t.folders.settings.set("w3", "shared");
      await t.folders.settings.set("w4", "shared");
      const b = await approve(t, 0xb7, "breq_1");
      await t.notes.createNote({ body: "s", path: "work/a" });
      await t.bridges.sharingBlocked();
      server.docs.set("shared_rules", old);
      expect(await t.bridges.sharingBlocked()).toBe("older_key");
      const tab2 = await page();
      let batches = 0;
      let clicked = false;
      let click: Promise<unknown> = Promise.resolve();
      intercept((method, path, body) => {
        if (isBatch(method, path)) {
          batches += 1;
          if (!clicked && !(body as { rotation?: unknown }).rotation) {
            clicked = true;
            click = tab2.bridges.revoke(b.bridge_id).catch(() => undefined);
          }
        }
        return null;
      });
      await t.bridges.resecure([b.bridge_id]).catch(() => undefined);
      await click;
      expect(batches).toBeLessThan(50);
    }, 60000);
  });

  describe("old documents, from before the version was bound", () => {
    async function oldVault() {
      const key = await contentKey();
      const seal = (name: string, bytes: Uint8Array, under = key) =>
        encryptEnvelope(bytes, under, adForVaultDocUnbound(name));
      const rules = [{ folder_path: "work", access: "shared", kind: "folder" }] as const;
      server.docs.set("folders", {
        payload: seal("folders", encodeFolders([{ folder_path: "work", deleted_at: null }])),
        version: 4,
      });
      server.docs.set("access_rules", {
        payload: seal("access_rules", encodeRules(rules)),
        version: 7,
      });
      server.docs.set("shared_rules", {
        payload: seal("shared_rules", encodeRules(rules), sharedKeyFor(key, 1)),
        version: 7,
      });
    }

    it("are refused, not opened, on a device with no mark, and nothing is written over them", async () => {
      const first = await page();
      first.lock();
      await oldVault();
      const before = JSON.stringify([...server.docs]);
      server.calls.length = 0;
      const fresh = createMemoryStore();
      const t = await page(fresh);
      await expect(t.folders.settings.list()).rejects.toThrow();
      await expect(t.folders.dirs.list()).rejects.toThrow();
      // Notes are not documents: a private note still lists and saves.
      await t.notes.list();
      await new Promise((r) => setTimeout(r, 20));
      expect(JSON.stringify([...server.docs])).toBe(before);
      expect(server.calls.filter((c) => isBatch(c.method, c.path))).toEqual([]);
    });

    it("are refused on a device that has seen a bound copy", async () => {
      const first = await page();
      await first.folders.settings.set("work", "shared");
      first.lock();
      await oldVault();
      const t = await page();
      await expect(t.folders.settings.list()).rejects.toThrow();
    });

    it("are sealed again by Re-secure sharing, from what this device's record holds", async () => {
      const first = await page();
      await first.folders.dirs.create("work");
      await first.folders.settings.set("work", "shared");
      first.lock();
      await oldVault();
      const t = await page();
      await t.bridges.resecure([]);
      const key = await contentKey();
      const rules = server.docs.get("access_rules");
      const plain = decryptEnvelope(
        rules?.payload as string,
        key,
        adForVaultDoc("access_rules", rules?.version as number),
      );
      expect(new TextDecoder().decode(plain)).toContain('"work"');
      expect(await t.folders.settings.list()).toEqual([
        { folder_path: "work", access: "shared", kind: "folder" },
      ]);
    });

    it("on a device with no record, Re-secure sharing starts them again, empty", async () => {
      const first = await page();
      first.lock();
      await oldVault();
      const t = await page(createMemoryStore());
      await t.bridges.resecure([]);
      expect(await t.folders.settings.list()).toEqual([]);
      expect(await t.folders.dirs.list()).toEqual([]);
    });
  });

  describe("forgetting this device", () => {
    /** The record as stored. */
    async function stored(on: Store = store) {
      const key = await contentKey();
      const raw = on.data.get(await deviceRecordName(key, SECRET.accountId));
      if (!raw) return null;
      const ad = adForLocalPrefs(`device-record\0${SECRET.accountId}`);
      return decodeRecord(new TextDecoder().decode(decryptEnvelope(raw, key, ad)));
    }

    async function everythingToForget(a: Transport) {
      await a.folders.settings.set("work", "shared");
      const c = await approve(a, 0x11, "breq_c");
      await a.notes.createNote({ body: "x", path: "own/x" });
      await a.notes.list();
      await a.bridges.revoke(c.bridge_id);
    }

    it("a tab open throughout does not put it back once there is a new record", async () => {
      const a = await page();
      const b = await page();
      await everythingToForget(a);
      await b.folders.settings.list();
      await b.notes.list();
      expect((await stored())?.floor).toBe(2);
      await a.forgetDevice();
      expect(store.data.size).toBe(0);
      const server2 = await page();
      await server2.notes.list();
      const fresh = await stored();
      await b.folders.settings.list().catch(() => undefined);
      expect(b.isUnlocked()).toBe(false);
      const after = await stored();
      expect(after?.revoked.size).toBe(fresh?.revoked.size);
      expect(after?.revoked.size).toBe(0);
    });

    it("a tab locked at the time, unlocking after a new record, does not put it back", async () => {
      const a = await page();
      const b = await page();
      await everythingToForget(a);
      await b.folders.settings.list();
      await b.notes.list();
      b.lock();
      await a.forgetDevice();
      await a.unlock(SECRET);
      await a.notes.list();
      a.lock();
      await b.unlock(SECRET);
      await b.notes.list();
      expect(b.isUnlocked()).toBe(true);
      expect((await stored())?.revoked.size).toBe(0);
    });

    it("what a write has in hand when the person forgets does not land after it", async () => {
      for (const tabs of [1, 2]) {
        const a = await page();
        const b = tabs === 1 ? a : await page();
        let release = () => undefined as void;
        const held = new Promise<void>((resolve) => {
          release = resolve;
        });
        const set = store.set;
        let holding = false;
        store.set = async (k, v) => {
          holding = true;
          await held;
          return set(k, v);
        };
        const writing = b.folders.settings.set("work", "shared").catch(() => undefined);
        await vi.waitFor(() => expect(holding).toBe(true));
        const forgetting = a.forgetDevice();
        await new Promise((r) => setTimeout(r, 20));
        release();
        await forgetting;
        store.set = set;
        await writing;
        expect(store.data.size).toBe(0);
        store.data.clear();
        a.lock();
        b.lock();
      }
    });

    it("a Disconnect answered as an unlock finds it forgotten does not bring it back", async () => {
      const a = await page();
      const b = await page();
      await a.folders.dirs.create("work");
      await a.folders.settings.set("work", "shared");
      const desk = await approve(a, 1, "desk");
      const old = await approve(a, 2, "old");
      await a.bridges.revoke(old.bridge_id);
      await b.folders.settings.list();
      let release = () => undefined as void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      let holding = false;
      let armed = true;
      const spy = globalThis.fetch as unknown as MockInstance<typeof fetch>;
      const inner = spy.getMockImplementation() as typeof fetch;
      spy.mockImplementation(async (input, init) => {
        const { pathname } = new URL(String(input));
        if (armed && init?.method === "DELETE" && pathname.includes(desk.bridge_id)) {
          armed = false;
          holding = true;
          const res = await inner(input, init);
          await held;
          return res;
        }
        return inner(input, init);
      });
      const going = b.bridges.revoke(desk.bridge_id).catch(() => undefined);
      await vi.waitFor(() => expect(holding).toBe(true));
      b.lock();
      await a.forgetDevice();
      await a.unlock(SECRET);
      await a.notes.list();
      a.lock();
      const get = store.get;
      let once = true;
      store.get = async (k) => {
        if (once) {
          once = false;
          release();
          await new Promise((r) => setTimeout(r, 30));
        }
        return get(k);
      };
      await b.unlock(SECRET);
      await new Promise((r) => setTimeout(r, 200));
      store.get = get;
      await going;
      expect((await stored())?.revoked.size).toBe(0);
    });

    /** The epoch of the record as stored. */
    async function storedEpoch() {
      const key = await contentKey();
      const raw = store.data.get(await deviceRecordName(key, SECRET.accountId));
      if (!raw) throw new Error("no record");
      const ad = adForLocalPrefs(`device-record\0${SECRET.accountId}`);
      return recordEpoch(new TextDecoder().decode(decryptEnvelope(raw, key, ad)));
    }

    /** Say on the channel Forget uses what this browser's other tabs hear. */
    async function tellTabs(message: unknown) {
      const channel = new BroadcastChannel("superstow-device-record");
      channel.postMessage(message);
      channel.close();
      await new Promise((r) => setTimeout(r, 50));
    }

    it("the other tab is told at once and locks, with no click, keeping nothing", async () => {
      const a = await page();
      const b = await page();
      await everythingToForget(a);
      await b.folders.settings.list();
      await b.notes.list();
      await a.forgetDevice();
      // No read, no write, no click in b.
      await vi.waitFor(() => expect(b.isUnlocked()).toBe(false));
      expect(store.data.size).toBe(0);
      // Its copy went with the lock: a new unlock starts on a new record, not the old one.
      await b.unlock(SECRET);
      await b.notes.list();
      expect(b.isUnlocked()).toBe(true);
      expect((await stored())?.revoked.size).toBe(0);
    });

    it("a tab with a listener saves what is open first, and writes nothing to the record", async () => {
      const a = await page();
      const b = await page();
      await everythingToForget(a);
      const note = await b.notes.createNote({ body: "typing", path: "own/y" });
      const read = await b.notes.readBody(note.note_id);
      const lockLikeTheRail = vi.fn();
      b.onForgottenElsewhere(lockLikeTheRail);
      await a.forgetDevice();
      await vi.waitFor(() => expect(lockLikeTheRail).toHaveBeenCalledTimes(1));
      // Still open for the flush, which lands.
      expect(b.isUnlocked()).toBe(true);
      await b.notes.patchBody(note.note_id, {
        body: "typing, saved",
        previousSnapshotId: read.snapshotId,
        opCount: read.opCount + 1,
      });
      expect(b.isUnlocked()).toBe(true);
      expect(store.data.size).toBe(0);
      b.lock();
      await b.unlock(SECRET);
      expect((await b.notes.readBody(note.note_id, { fresh: true })).body).toBe("typing, saved");
      await b.notes.list();
      expect(b.isUnlocked()).toBe(true);
      expect((await stored())?.revoked.size).toBe(0);
    });

    it("177: a record found gone at a read saves what is open first, as a Forget heard does", async () => {
      const a = await page();
      const b = await page();
      await everythingToForget(a);
      await b.folders.settings.list();
      const note = await b.notes.createNote({ body: "typing", path: "own/y" });
      const read = await b.notes.readBody(note.note_id);
      const lockLikeTheRail = vi.fn();
      b.onForgottenElsewhere(lockLikeTheRail);
      // Gone with no word from another tab: the browser evicted it, or site data was cleared.
      store.data.clear();
      await b.folders.settings.list().catch(() => undefined);
      expect(lockLikeTheRail).toHaveBeenCalledTimes(1);
      // Still open for the flush, which lands, and nothing goes back into the store.
      expect(b.isUnlocked()).toBe(true);
      await b.notes.patchBody(note.note_id, {
        body: "typing, saved",
        previousSnapshotId: read.snapshotId,
        opCount: read.opCount + 1,
      });
      await b.folders.settings.list().catch(() => undefined);
      expect(lockLikeTheRail).toHaveBeenCalledTimes(1);
      expect(store.data.size).toBe(0);
      b.lock();
      // The lock forgot its copy: the next unlock starts a new record, not the old one.
      await b.unlock(SECRET);
      expect((await b.notes.readBody(note.note_id, { fresh: true })).body).toBe("typing, saved");
      await b.notes.list();
      expect(b.isUnlocked()).toBe(true);
      expect((await stored())?.revoked.size).toBe(0);
    });

    it("heard with nothing to save first, as mid-unlock, it forgets its copy at once", async () => {
      const t = await page();
      await t.notes.createNote({ body: "x", path: "own/x" });
      const key = await contentKey();
      const account = SECRET.accountId;
      const name = await deviceRecordName(key, account);
      const epoch = await storedEpoch();
      for (const flushes of [false, true]) {
        const onRecordGone = vi.fn();
        const vault = createSealedVault({
          api: createApiClient({ sessionStore: createTestSessionStore(), clientIdStore }),
          getKey: () => key,
          getAccountId: () => account,
          deviceBackend: store,
          onRecordGone,
          onForgottenElsewhere: () => flushes,
        });
        await vault.openRecord();
        await tellTabs({ forgotten: name, epoch });
        // With a flush to come, it waits for the lock; with none, it is gone now.
        expect(onRecordGone).toHaveBeenCalledTimes(flushes ? 0 : 1);
        vault.clear();
      }
    });

    it("locks no tab for another account, a page without the key, or a newer record", async () => {
      const b = await page();
      await b.notes.createNote({ body: "x", path: "own/x" });
      const heard = vi.fn();
      b.onForgottenElsewhere(heard);
      const key = await contentKey();
      const mine = await deviceRecordName(key, SECRET.accountId);
      const epoch = await storedEpoch();
      await tellTabs({ forgotten: await deviceRecordName(key, "ACRN-OTHER-0002"), epoch: null });
      await tellTabs({
        forgotten: await deviceRecordName(new Uint8Array(32), SECRET.accountId),
        epoch: null,
      });
      await tellTabs({ forgotten: mine, epoch: "an-epoch-this-tab-is-not-on" });
      await tellTabs({ forgotten: 7, epoch: null });
      await tellTabs("forget");
      expect(heard).not.toHaveBeenCalled();
      expect(b.isUnlocked()).toBe(true);
      // The real one does, so the cases above were heard and turned down.
      await tellTabs({ forgotten: mine, epoch });
      expect(heard).toHaveBeenCalledTimes(1);
    });

    it("a record with no epoch, from a tab on the build before, locks nothing", async () => {
      const a = await page();
      await a.notes.createNote({ body: "x", path: "own/x" });
      const key = await contentKey();
      const name = await deviceRecordName(key, SECRET.accountId);
      const ad = adForLocalPrefs(`device-record\0${SECRET.accountId}`);
      const was = await stored();
      store.data.set(
        name,
        encryptEnvelope(new TextEncoder().encode(encodeRecord(was as DeviceRecord)), key, ad),
      );
      await a.folders.settings.list();
      expect(a.isUnlocked()).toBe(true);
    });

    it("two tabs on a record with no epoch agree on one, so a write by either locks neither", async () => {
      const a = await page();
      await a.notes.createNote({ body: "x", path: "own/x" });
      const key = await contentKey();
      const name = await deviceRecordName(key, SECRET.accountId);
      const ad = adForLocalPrefs(`device-record\0${SECRET.accountId}`);
      const was = await stored();
      store.data.set(
        name,
        encryptEnvelope(new TextEncoder().encode(encodeRecord(was as DeviceRecord)), key, ad),
      );
      await a.folders.settings.list();
      const b = await page();
      await b.folders.settings.list();
      await b.folders.settings.set("work", "shared");
      expect(b.isUnlocked()).toBe(true);
      await a.folders.settings.list();
      expect(a.isUnlocked()).toBe(true);
    });

    /** The record as a tab on the build before wrote it: the same, with no epoch. */
    async function withNoEpoch() {
      const key = await contentKey();
      const name = await deviceRecordName(key, SECRET.accountId);
      const ad = adForLocalPrefs(`device-record\0${SECRET.accountId}`);
      const was = await stored();
      store.data.set(
        name,
        encryptEnvelope(new TextEncoder().encode(encodeRecord(was as DeviceRecord)), key, ad),
      );
      return name;
    }

    it("a record with no epoch on a store whose writes hang still lets sharing run", async () => {
      const a = await page();
      await a.notes.createNote({ body: "x", path: "own/x" });
      a.lock();
      await withNoEpoch();
      let asked = 0;
      store.set = () => {
        asked += 1;
        return new Promise(() => undefined);
      };
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      try {
        let b: Transport | undefined;
        void page().then((t) => {
          b = t;
        });
        // WebCrypto and argon2id run on their own clock: time counts from the stamp.
        for (let i = 0; i < 100000 && asked === 0; i++) {
          await new Promise((r) => setImmediate(r));
        }
        for (let i = 0; i < 7 && !b; i++) {
          await vi.advanceTimersByTimeAsync(1000);
          for (let j = 0; j < 50 && !b; j++) await new Promise((r) => setImmediate(r));
        }
        if (!b) throw new Error("the unlock did not finish");
        expect(asked).toBe(1);
        await expect(b.bridges.sharingBlocked()).resolves.toBeNull();
      } finally {
        vi.useRealTimers();
      }
    });

    it("a Disconnect in the quiet after a hung stamp refuses sharing until it is written", async () => {
      const a = await page();
      await a.folders.settings.set("work", "shared");
      const gone = await approve(a, 0x21, "breq_gone");
      await withNoEpoch();
      const realSet = store.set;
      let asked = 0;
      let answer = () => undefined as unknown;
      store.set = (k, v) => {
        asked += 1;
        if (asked > 1) return realSet(k, v);
        return new Promise<void>((r) => {
          answer = () => realSet(k, v).then(r);
        });
      };
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      try {
        let done = false;
        void a.folders.settings.list().finally(() => {
          done = true;
        });
        for (let i = 0; i < 100000 && asked === 0; i++) {
          await new Promise((r) => setImmediate(r));
        }
        for (let i = 0; i < 7 && !done; i++) {
          await vi.advanceTimersByTimeAsync(1000);
          for (let j = 0; j < 50 && !done; j++) await new Promise((r) => setImmediate(r));
        }
        if (!done) throw new Error("the read did not finish");
        await expect(a.bridges.sharingBlocked()).resolves.toBeNull();
        // In the quiet that follows, the Disconnect cannot reach the store.
        const said = await a.bridges.revoke(gone.bridge_id).then(
          () => "",
          (e: Error) => e.message,
        );
        // 199: it says the record is waiting, and that a reload may lose the mark.
        expect(said).toContain("still saving its sharing record");
        expect(said).toContain("reloading before it saves may lose");
        expect(said).not.toContain("then reload");
        // 204: Settings says the same, not that storage is broken.
        await expect(a.bridges.sharingBlocked()).resolves.toBe("record_waiting");
        // The store answers again, and once the quiet is over the next read writes it.
        await answer();
        vi.setSystemTime(Date.now() + 31_000);
        await a.folders.settings.list();
        await expect(a.bridges.sharingBlocked()).resolves.toBeNull();
      } finally {
        vi.useRealTimers();
      }
      // And a reload keeps it.
      expect((await stored())?.revoked.has(gone.bridge_id)).toBe(true);
      const b = await page();
      await expect(b.bridges.sharingBlocked()).resolves.toBeNull();
    });

    it("a stamp that failed once is not tried again while the record is unchanged", async () => {
      const a = await page();
      await a.notes.createNote({ body: "x", path: "own/x" });
      await withNoEpoch();
      const realSet = store.set;
      let asked = 0;
      store.set = (k, v) => {
        asked += 1;
        return asked === 1 ? Promise.reject(new Error("transient")) : realSet(k, v);
      };
      await a.folders.settings.list();
      expect(asked).toBe(1);
      await a.folders.settings.list();
      await a.notes.list();
      expect(asked).toBe(1);
      await expect(a.bridges.sharingBlocked()).resolves.toBeNull();
    });

    it("after a stamp that failed, a record forgotten elsewhere still locks this tab", async () => {
      const a = await page();
      await everythingToForget(a);
      a.lock();
      const name = await withNoEpoch();
      const realSet = store.set;
      let failing = true;
      store.set = (k, v) => (failing ? Promise.reject(new Error("transient")) : realSet(k, v));
      // Its first read is of a record with no epoch, and the stamp fails.
      const b = await page();
      await b.folders.settings.list();
      failing = false;
      // Forgotten by a tab whose message this one never heard.
      store.data.delete(name);
      await b.folders.settings.list().catch(() => undefined);
      expect(b.isUnlocked()).toBe(false);
      expect(store.data.has(name)).toBe(false);
    });

    it("a record with no epoch on a store that cannot write still lets sharing run", async () => {
      const a = await page();
      await a.notes.createNote({ body: "x", path: "own/x" });
      const key = await contentKey();
      const name = await deviceRecordName(key, SECRET.accountId);
      const ad = adForLocalPrefs(`device-record\0${SECRET.accountId}`);
      const was = await stored();
      a.lock();
      store.data.set(
        name,
        encryptEnvelope(new TextEncoder().encode(encodeRecord(was as DeviceRecord)), key, ad),
      );
      store.set = () => Promise.reject(new Error("quota"));
      const b = await page();
      await expect(b.bridges.sharingBlocked()).resolves.toBeNull();
      await b.folders.settings.list();
      await expect(b.bridges.sharingBlocked()).resolves.toBeNull();
    });

    it("a device that cannot write its record stays unlocked, and private work runs", async () => {
      const full = createMemoryStore();
      full.set = () => Promise.reject(new Error("quota"));
      const t = await page(full);
      for (const path of ["own/a", "own/b", "own/c"]) {
        await expect(t.notes.createNote({ body: "mine", path })).resolves.toBeTruthy();
        expect(t.isUnlocked()).toBe(true);
      }
      await expect(t.bridges.sharingBlocked()).resolves.toBe("no_record");
    });

    it("deleting the account deletes the record too", async () => {
      const t = await page();
      await t.notes.createNote({ body: "x", path: "own/x" });
      expect(store.data.size).toBe(1);
      intercept((method, path) =>
        method === "DELETE" && path.endsWith("/account") ? json(200, {}) : null,
      );
      await t.deleteAccount(SECRET.passphrase);
      expect(store.data.size).toBe(0);
      expect(t.isUnlocked()).toBe(false);
    });
  });

  describe("a bridge kept on an old key (spec 166)", () => {
    /** What a bridge files: sealed under shared key `version`, under an id of its own. */
    async function file(id: string, version: number, pairing: string, text = "from the agent") {
      const key = sharedKeyFor(await contentKey(), version);
      server.waiting.push({
        ...proposal(id, null as unknown as string),
        pairing_id: pairing,
        seal_key: version,
        body_ciphertext: encryptEnvelope(
          new TextEncoder().encode(text),
          key,
          adForProposal(id, pairing),
        ),
        meta: encryptEnvelope(
          new TextEncoder().encode(JSON.stringify({ path: "work/from-agent" })),
          key,
          adForProposalMeta(id),
        ),
      });
    }
    const item = (p: Proposal) => ({
      proposal: p,
      badge: "new" as const,
      pairingLabel: "x",
      body: "from the agent",
    });
    const accepts = () => server.calls.filter((c) => /\/accept$/.test(c.path));

    async function twoBridges() {
      const t = await page();
      await t.folders.dirs.create("work");
      await t.folders.settings.set("work", "shared");
      const stays = await approve(t, 1, "desk");
      const gone = await approve(t, 2, "laptop");
      return { t, stays, gone };
    }

    it("the proposal is refused, says which bridge, and nothing is sealed under the old key", async () => {
      const { t, stays, gone } = await twoBridges();
      await t.bridges.revoke(gone.bridge_id);
      expect(server.sharedKeyVersion()).toBe(2);
      // The server hides the rotation from the bridge that stayed, and takes its next
      // proposal under the key the disconnected bridge still holds.
      await file("prop_behind", 1, stays.bridge_id);
      server.calls.length = 0;

      const [listed] = await t.proposals.list("pending");
      expect(listed?.kept_behind).toBe(true);
      expect(await t.proposals.readBody(listed as Proposal)).toEqual({ body: "from the agent" });
      await expect(t.proposals.accept(item(listed as Proposal))).rejects.toThrow(
        /desk is behind: .*older shared key.*server may be hiding a key change.*Disconnect it, then approve it again/,
      );
      expect(accepts()).toEqual([]);
      expect(sharedSeals()).toEqual([]);
      expect(server.calls.filter((c) => c.method !== "GET" && c.method !== "HEAD")).toEqual([]);
    });

    it("refuses an edit the same way, and leaves the note as it was", async () => {
      const { t, stays, gone } = await twoBridges();
      const note = await t.notes.createNote({ body: "text", path: "work/a" });
      await t.bridges.revoke(gone.bridge_id);
      await file("prop_edit", 1, stays.bridge_id);
      const row = server.waiting[0] as Record<string, unknown>;
      row.target_note_id = note.note_id;
      const head = server.notes.get(note.note_id)?.snapshot.snapshot_id;
      server.calls.length = 0;
      const [listed] = await t.proposals.list("pending");
      await expect(t.proposals.accept(item(listed as Proposal))).rejects.toThrow(/desk is behind/);
      expect(accepts()).toEqual([]);
      expect(server.notes.get(note.note_id)?.snapshot.snapshot_id).toBe(head);
    });

    it("an honest proposal waiting when the key moves is not refused, on any device", async () => {
      const { t, stays, gone } = await twoBridges();
      await file("prop_honest", 1, stays.bridge_id);
      await t.bridges.revoke(gone.bridge_id);
      expect(server.sharedKeyVersion()).toBe(2);
      const [listed] = await t.proposals.list("pending");
      expect(listed?.kept_behind).toBeUndefined();
      await expect(t.proposals.accept(item(listed as Proposal))).resolves.toBeTruthy();
      expect(accepts()).toHaveLength(1);

      // Another device, with no record: it reads the list from the sealed document.
      const other = await page(createMemoryStore());
      const [seen] = await other.proposals.list("pending");
      expect(seen?.kept_behind).toBeUndefined();
    });

    describe("175: what lands without review", () => {
      /** A note a bridge files without review: sealed under shared key `version`. */
      async function fileNote(id: string, version: number, pairing: string, path: string) {
        const key = sharedKeyFor(await contentKey(), version);
        server.notes.set(id, {
          note_id: id,
          meta: encryptEnvelope(
            new TextEncoder().encode(
              JSON.stringify({ v: 1, path, frontmatter: {}, structure: null }),
            ),
            key,
            adForNoteMeta(id),
          ),
          meta_version: 1,
          access: "shared",
          seal_key: version,
          deleted_at: null,
          updated_at: "2026-11-09T00:00:00Z",
          snapshot: { snapshot_id: `s_${id}`, payload: "", op_count: 0, seal_key: version },
          origin: { pairing_id: pairing },
          level_confirmed: false,
        });
      }
      const listedNote = async (t: Transport, id: string) =>
        (await t.notes.list()).find((n) => n.note_id === id);

      it("a note filed under the old key is flagged, stays as it is, and Keep is refused", async () => {
        const { t, stays, gone } = await twoBridges();
        await t.bridges.revoke(gone.bridge_id);
        expect(server.sharedKeyVersion()).toBe(2);
        await fileNote("note_behind", 1, stays.bridge_id, "work/from-agent");
        server.calls.length = 0;

        const listed = await listedNote(t, "note_behind");
        expect(listed).toMatchObject({ kept_behind: true, landed_outside_trusted: true });
        await expect(t.notes.keep("note_behind")).rejects.toThrow(
          /is behind: this note is sealed under an older shared key.*Disconnect that bridge, and connect it again only if you still use it\. Nothing was kept\./,
        );
        await t.notes.list();
        expect(server.notes.get("note_behind")).toMatchObject({
          seal_key: 1,
          level_confirmed: false,
        });
        expect(sharedSeals()).toEqual([]);

        await t.notes.delete("note_behind");
        expect(server.notes.get("note_behind")?.deleted_at).not.toBeNull();
      });

      it("one filed in a trusted folder under the old key is not confirmed unasked", async () => {
        const { t, stays, gone } = await twoBridges();
        await t.folders.settings.set("work", "trusted");
        await t.bridges.revoke(gone.bridge_id);
        await fileNote("note_behind", 1, stays.bridge_id, "work/from-agent");

        expect(await listedNote(t, "note_behind")).toMatchObject({ kept_behind: true });
        await t.folders.settings.list();
        await t.notes.list();

        expect(server.notes.get("note_behind")).toMatchObject({
          seal_key: 1,
          level_confirmed: false,
        });
      });

      it("an unrelated write leaves it on the old key, and still flagged", async () => {
        const { t, stays, gone } = await twoBridges();
        await t.bridges.revoke(gone.bridge_id);
        await fileNote("note_behind", 1, stays.bridge_id, "work/from-agent");
        expect(await listedNote(t, "note_behind")).toMatchObject({ kept_behind: true });

        await t.folders.settings.set("other", "private");
        await t.notes.createNote({ body: "shared", path: "work/b" });

        expect(server.notes.get("note_behind")).toMatchObject({
          seal_key: 1,
          level_confirmed: false,
        });
        expect(await listedNote(t, "note_behind")).toMatchObject({ kept_behind: true });
      });

      it("a listing with only it to settle starts no write", async () => {
        const { t, stays, gone } = await twoBridges();
        await t.bridges.revoke(gone.bridge_id);
        await fileNote("note_behind", 1, stays.bridge_id, "work/from-agent");
        await t.notes.list();
        server.calls.length = 0;

        await t.notes.list();
        // The listing settles access after it answers, so give that time to start.
        await new Promise((r) => setTimeout(r, 30));

        // One read of the documents, the listing's own: a write would read them again.
        expect(server.calls.filter((c) => c.path === "/vault-docs")).toHaveLength(1);
        expect(server.calls.filter((c) => c.method !== "GET" && c.method !== "HEAD")).toEqual([]);
      });

      // As SECURITY.md says: a rotation moves it, and the warning goes with it.
      it.each([
        ["a shared folder, where it waits for Keep", "shared", true],
        ["a trusted folder, where it lands with no card", "trusted", undefined],
      ])("a rotation moves it to the new key and ends the warning, in %s", async (_, access, outside) => {
        const { t, stays, gone } = await twoBridges();
        await t.folders.settings.set("work", access as "shared" | "trusted");
        await t.bridges.revoke(gone.bridge_id);
        await fileNote("note_behind", 1, stays.bridge_id, "work/from-agent");
        expect(await listedNote(t, "note_behind")).toMatchObject({ kept_behind: true });

        await t.bridges.revoke(stays.bridge_id);

        expect(server.notes.get("note_behind")?.seal_key).toBe(3);
        const listed = await listedNote(t, "note_behind");
        expect(listed?.kept_behind).toBeUndefined();
        expect(listed?.landed_outside_trusted).toBe(outside);
      });

      it("one filed honestly before the key moved is not flagged, and Keep lands", async () => {
        const { t, stays, gone } = await twoBridges();
        await fileNote("note_honest", 1, stays.bridge_id, "work/from-agent");
        await t.bridges.revoke(gone.bridge_id);
        expect(server.notes.get("note_honest")?.seal_key).toBe(2);

        const listed = await listedNote(t, "note_honest");
        expect(listed?.kept_behind).toBeUndefined();
        await t.notes.keep("note_honest");
        expect(server.notes.get("note_honest")?.level_confirmed).toBe(true);
      });

      it("decided: an auto-accepted proposal under key 1 at floor 2 shows in History unflagged", async () => {
        const { t, stays, gone } = await twoBridges();
        await t.bridges.revoke(gone.bridge_id);
        await file("prop_auto", 1, stays.bridge_id);
        const row = server.waiting.pop() as Record<string, unknown>;
        server.resolved.push({ ...row, status: "accepted", auto_accepted: true });

        const [listed] = await t.proposals.list("resolved");

        expect(listed?.proposal_id).toBe("prop_auto");
        expect(listed?.kept_behind).toBeUndefined();
      });
    });

    it("stays not refused through later rotations and pin writes", async () => {
      const { t, stays, gone } = await twoBridges();
      await file("prop_honest", 1, stays.bridge_id);
      await t.bridges.revoke(gone.bridge_id);
      await approve(t, 3, "third");
      const another = await approve(t, 4, "fourth");
      await t.bridges.revoke(another.bridge_id);
      expect(server.sharedKeyVersion()).toBe(3);
      const [listed] = await t.proposals.list("pending");
      expect(listed?.kept_behind).toBeUndefined();
    });

    it("a proposal filed while the rotation is being prepared cannot be missed", async () => {
      const { t, stays, gone } = await twoBridges();
      let filed = false;
      const racing = await (async () => {
        const key = sharedKeyFor(await contentKey(), 1);
        return encryptEnvelope(
          new TextEncoder().encode("from the agent"),
          key,
          adForProposal("prop_race", stays.bridge_id),
        );
      })();
      const meta = encryptEnvelope(
        new TextEncoder().encode(JSON.stringify({ path: "work/from-agent" })),
        sharedKeyFor(await contentKey(), 1),
        adForProposalMeta("prop_race"),
      );
      // After the browser read the queue, and before its batch: an honest server
      // takes it, since the key has not moved yet.
      intercept((method, path, body) => {
        if (isBatch(method, path) && (body as { rotation?: unknown }).rotation && !filed) {
          filed = true;
          server.waiting.push({
            ...proposal("prop_race", null as unknown as string),
            pairing_id: stays.bridge_id,
            seal_key: 1,
            body_ciphertext: racing,
            meta,
          });
        }
        return null;
      });
      await t.bridges.revoke(gone.bridge_id);
      expect(server.sharedKeyVersion()).toBe(2);
      const [listed] = await t.proposals.list("pending");
      expect(listed?.proposal_id).toBe("prop_race");
      expect(listed?.kept_behind).toBeUndefined();
    });

    it("Disconnect does not vouch for the proposal that prompted it", async () => {
      const { t, stays, gone } = await twoBridges();
      await t.bridges.revoke(gone.bridge_id);
      await file("prop_behind", 1, stays.bridge_id);
      await t.bridges.revoke(stays.bridge_id);
      expect(server.sharedKeyVersion()).toBe(3);
      const [listed] = await t.proposals.list("pending");
      expect(listed?.kept_behind).toBe(true);
      await expect(t.proposals.accept(item(listed as Proposal))).rejects.toThrow(/is behind/);
      expect(accepts()).toEqual([]);
    });

    it("after a reload, and in a page that did not rotate", async () => {
      const { t, stays, gone } = await twoBridges();
      await t.bridges.revoke(gone.bridge_id);
      await file("prop_behind", 1, stays.bridge_id);
      t.lock();
      const again = await page();
      const [listed] = await again.proposals.list("pending");
      expect(listed?.kept_behind).toBe(true);
    });

    /** Answers the queue's read as `row` for this one proposal, while armed. */
    function lieInTheQueue(id: string, row: (p: Record<string, unknown>) => unknown) {
      let armed = false;
      intercept((method, path) => {
        if (!armed || method !== "GET" || !path.endsWith("/account/proposals")) return null;
        return json(
          200,
          server.waiting.map((p) => (p.proposal_id === id ? row(p) : p)),
        );
      });
      return (on: boolean) => {
        armed = on;
      };
    }

    it("a queue that names the current key for one read does not get it on the list", async () => {
      const { t, stays, gone } = await twoBridges();
      await t.bridges.revoke(gone.bridge_id);
      await file("prop_behind", 1, stays.bridge_id);
      const lie = lieInTheQueue("prop_behind", (p) => ({
        ...p,
        seal_key: server.sharedKeyVersion(),
      }));
      lie(true);
      await t.bridges.revoke(stays.bridge_id);
      lie(false);
      const [listed] = await t.proposals.list("pending");
      expect(listed?.kept_behind).toBe(true);
      await expect(t.proposals.accept(item(listed as Proposal))).rejects.toThrow(/is behind/);
      expect(accepts()).toEqual([]);
      const other = await page(createMemoryStore());
      const [seen] = await other.proposals.list("pending");
      expect(seen?.kept_behind).toBe(true);
    });

    it("a row whose id is not a string does not reach the sealed list", async () => {
      const { t, stays, gone } = await twoBridges();
      await file("prop_x", 1, stays.bridge_id);
      const row = server.waiting.pop();
      intercept((method, path) =>
        method === "GET" && path.endsWith("/account/proposals")
          ? json(200, [{ ...row, proposal_id: 5 }])
          : null,
      );
      await t.bridges.revoke(gone.bridge_id);
      const again = await page();
      await expect(again.notes.createNote({ body: "mine", path: "own/x" })).resolves.toBeTruthy();
    });

    it("a row that does not open under its key offers no Disconnect", async () => {
      const { t, stays, gone } = await twoBridges();
      await t.bridges.revoke(gone.bridge_id);
      await file("prop_forged", 1, stays.bridge_id);
      (server.waiting[0] as Record<string, unknown>).body_ciphertext = "junk";
      const [listed] = await t.proposals.list("pending");
      expect(listed?.kept_behind).toBeUndefined();
    });

    describe("while a read crosses another device's rotation", () => {
      /** Documents and number from before device 2's rotation, once, after a listing
       *  from after it has raised this page's floor. */
      async function crossing() {
        const { t, stays, gone } = await twoBridges();
        await t.notes.createNote({ body: "shared text", path: "work/a" });
        await t.notes.list();
        await file("prop_edit", 1, stays.bridge_id);
        const [listed] = await t.proposals.list("pending");
        expect(listed?.kept_behind).toBeUndefined();
        const staleDocs = [...server.docs].map(([name, d]) => ({ name, ...d }));
        const other = await page(createMemoryStore());
        await other.notes.list();
        await other.bridges.revoke(gone.bridge_id);
        expect(server.sharedKeyVersion()).toBe(2);
        await t.notes.list();
        let stale = true;
        const spy = globalThis.fetch as unknown as MockInstance<typeof fetch>;
        const inner = spy.getMockImplementation() as typeof fetch;
        spy.mockImplementation(async (input, init) => {
          const { pathname } = new URL(String(input));
          if (stale && (init?.method ?? "GET") === "GET") {
            if (pathname.endsWith("/vault-docs")) return json(200, staleDocs);
            if (pathname.endsWith("/account")) {
              const res = await inner(input, init);
              return json(200, { ...((await res.json()) as object), shared_key_version: 1 });
            }
          }
          return inner(input, init);
        });
        return {
          t,
          listed: listed as Proposal,
          settle: () => {
            stale = false;
          },
        };
      }

      it("an accept is refused for what it is, not as a bridge kept behind, and lands next", async () => {
        const { t, listed, settle } = await crossing();
        const refused = await t.proposals.accept(item(listed)).catch((e: Error) => e.message);
        expect(refused).toMatch(/older shared key or sharing settings/);
        expect(refused).not.toMatch(/is behind/);
        settle();
        const [again] = await t.proposals.list("pending");
        expect(again?.kept_behind).toBeUndefined();
        await expect(t.proposals.accept(item(again as Proposal))).resolves.toBeTruthy();
      });

      it("the list does not call it behind", async () => {
        const { t } = await crossing();
        const [listed] = await t.proposals.list("pending");
        expect(listed?.kept_behind).toBeUndefined();
      });
    });

    it("an old row of one settled elsewhere says so, and does not blame the bridge", async () => {
      const { t, stays, gone } = await twoBridges();
      await file("prop_settled", 1, stays.bridge_id);
      const [listed] = await t.proposals.list("pending");
      // Another device discards it, and then the key moves.
      server.waiting.length = 0;
      await t.bridges.revoke(gone.bridge_id);
      const refused = await t.proposals
        .accept(item(listed as Proposal))
        .catch((e: Error) => e.message);
      expect(refused).toMatch(/already settled/);
      expect(refused).not.toMatch(/is behind/);
      expect(accepts()).toEqual([]);
    });

    it("a list that crosses one settled and a rotation does not call it behind", async () => {
      const { t, stays, gone } = await twoBridges();
      await file("prop_settled", 1, stays.bridge_id);
      const other = await page(createMemoryStore());
      await other.notes.list();
      let armed = true;
      const spy = globalThis.fetch as unknown as MockInstance<typeof fetch>;
      const inner = spy.getMockImplementation() as typeof fetch;
      spy.mockImplementation(async (input, init) => {
        const { pathname } = new URL(String(input));
        if (armed && (init?.method ?? "GET") === "GET" && pathname.endsWith("/account/proposals")) {
          armed = false;
          const rows = [...server.waiting];
          server.waiting.length = 0;
          await other.bridges.revoke(gone.bridge_id);
          return json(200, rows);
        }
        return inner(input, init);
      });
      const listed = await t.proposals.list("pending");
      expect(listed.filter((p) => p.kept_behind)).toEqual([]);
    });

    it("takes the word of no server for whether a proposal is behind", async () => {
      const { t, stays, gone } = await twoBridges();
      await t.bridges.revoke(gone.bridge_id);
      await file("prop_now", 2, stays.bridge_id);
      (server.waiting[0] as Record<string, unknown>).kept_behind = true;
      const [listed] = await t.proposals.list("pending");
      expect(listed?.kept_behind).toBeUndefined();
    });

    it("a proposal under the current key is not refused", async () => {
      const { t, stays, gone } = await twoBridges();
      await t.bridges.revoke(gone.bridge_id);
      await file("prop_now", 2, stays.bridge_id);
      const [listed] = await t.proposals.list("pending");
      expect(listed?.kept_behind).toBeUndefined();
      await expect(t.proposals.accept(item(listed as Proposal))).resolves.toBeTruthy();
    });
  });

  /// The editor shows a refusal's message only when this app wrote it: a server
  /// can send any text, and it must not read as the app's own.
  describe("words for the person", () => {
    it("a save the server refuses keeps the server's words unmarked", async () => {
      const t = await page();
      const note = await t.notes.createNote({ body: "x", path: "own/a" });
      const read = await t.notes.readBody(note.note_id, { fresh: true });
      intercept((method, path) =>
        method === "PATCH" && path.endsWith(`/notes/${note.note_id}`)
          ? json(400, { code: "invalid_input", message: "snapshot.payload is required" })
          : null,
      );
      await expect(
        t.notes.patchBody(note.note_id, {
          body: "after",
          opCount: read.opCount,
          previousSnapshotId: read.snapshotId,
        }),
      ).rejects.toMatchObject({ code: "invalid_input", forPerson: false });
    });

    it("a save that pays the rotation, refused inside it, keeps the app's words marked", async () => {
      const t = await page();
      await t.folders.settings.set("work", "shared");
      const note = await t.notes.createNote({ body: "x", path: "work/a" });
      const restore = backup();
      const gone = await approve(t, 0x51, "breq_gone");
      let refusing = true;
      intercept((method, path, body) =>
        refusing && isBatch(method, path) && (body as { rotation?: unknown }).rotation
          ? down()
          : null,
      );
      await expect(t.bridges.revoke(gone.bridge_id)).rejects.toThrow();
      refusing = false;
      const read = await t.notes.readBody(note.note_id, { fresh: true });
      // The rotation's own list of bridges is when the server goes back: the save's
      // check has passed, and the rotation reads the documents again after it.
      let armed = true;
      intercept((method, path) => {
        if (armed && method === "GET" && path.endsWith("/bridges")) {
          armed = false;
          restore();
        }
        return null;
      });
      server.calls.length = 0;

      await expect(
        t.notes.patchBody(note.note_id, {
          body: "after",
          opCount: read.opCount,
          previousSnapshotId: read.snapshotId,
        }),
      ).rejects.toMatchObject({
        message: expect.stringMatching(/older shared key/),
        forPerson: true,
      });
      expect(armed).toBe(false);
      expect(sharedSeals()).toEqual([]);
    });

    it("marks what the planner wrote, not what a document decoder found", () => {
      expect(asApiError(new PlanError("invalid", "Choose a folder."))).toMatchObject({
        code: "invalid_input",
        forPerson: true,
      });
      expect(asApiError(new VaultDocError("the bridges document is malformed"))).toMatchObject({
        code: "invalid_input",
        forPerson: false,
      });
    });
  });
});

/** The AD documents were sealed under before the version was bound. */
function adForVaultDocUnbound(name: string): Uint8Array {
  return new TextEncoder().encode(`${name}\x0b`);
}
