/**
 * The device record, end to end on the fake server: what the gate must not
 * forget has to hold after a reload and in a second tab. A "reload" is a new
 * transport on the same record, which is all a page keeps. A second tab is two
 * transports on one record at once. Another device is a transport on a record of
 * its own. The merge, the sealed form and IndexedDB are in
 * `device-record-store.test.ts`.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApiClient } from "@/lib/api/client";
import { apiDetail } from "@/lib/api/errors";
import type { Proposal } from "@/lib/api/types";
import {
  adForLocalPrefs,
  adForNoteMeta,
  adForProposal,
  adForProposalMeta,
  adForSnapshot,
  adForVaultDoc,
  decryptEnvelope,
  encryptEnvelope,
  sharedKeyFor,
} from "@/lib/crypto";
import { PlanError } from "@/lib/folders/plan";
import { encodeFolders, encodeRules, VaultDocError } from "@/lib/folders/vault-docs";
import { encodeMeta } from "@/lib/notes/sealed-meta";
import {
  decodeRecord,
  deviceRecordName,
  encodeRecord,
  recordEpoch,
} from "@/lib/transport/device-record";
import { createSealGate } from "@/lib/transport/seal-gate";
import { asApiError, createSealedVault } from "@/lib/transport/sealed-vault";
import type { KeyChangeCheck, Transport } from "@/lib/transport/types";
import { type FakeServer, installFakeServer } from "./fake-server";
import {
  approveBridge,
  bridgeKey,
  contentKey as contentKeyOn,
  intercept,
  json,
  TEST_KDF as KDF,
  makeHttpTransport,
  TEST_SECRET as SECRET,
} from "./harness";

type Store = {
  readonly data: Map<string, string>;
  get(key: string): Promise<string | undefined>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
};
type NoteRef = { readonly note_id: string };
type Read = Awaited<ReturnType<Transport["notes"]["readBody"]>>;
type Doc = { payload: string; version: number };
type DocName = "bridges" | "access_rules" | "folders" | "shared_rules";
const DOC_NAMES: ReadonlyArray<DocName> = ["bridges", "access_rules", "folders", "shared_rules"];

const FORGED_HEAD = "snap_forged";

/** What IndexedDB is to a page: outlives it, and is shared with its other tabs. */
function createMemoryStore(): Store {
  const data = new Map<string, string>();
  return {
    data,
    get: (k) => Promise.resolve(data.get(k)),
    set: (k, v) => {
      data.set(k, v);
      return Promise.resolve();
    },
    delete: (k) => {
      data.delete(k);
      return Promise.resolve();
    },
  };
}

/** Resolves once something, such as a request held back, is let go. */
function latch() {
  let release: () => void = () => undefined;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { released, release: () => release() };
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const bytes = (text: string) => new TextEncoder().encode(text);
const opened = (sealed: string, key: Uint8Array, ad: Uint8Array) =>
  new TextDecoder().decode(decryptEnvelope(sealed, key, ad));
const down = () => json(503, { code: "unavailable", message: "down" });
/** A refusal in this app's own words, which the editor may show. */
const forPerson = (message: RegExp) => ({
  message: expect.stringMatching(message),
  forPerson: true,
});

const isDelete = (method: string, path: string) =>
  method === "DELETE" && /\/bridges\/[^/]+$/.test(path);
const isBatch = (method: string, path: string) =>
  method === "POST" && path.endsWith("/notes/batch");
const isRotation = (method: string, path: string, body: unknown) =>
  isBatch(method, path) && Boolean((body as { rotation?: unknown }).rotation);
/** The documents a batch carried. */
const docsIn = (body: unknown) =>
  ((body as { docs?: Array<{ name: string }> } | null)?.docs ?? []).map((d) => d.name);

/** Every rotation fails until the returned function is called. */
const refuseRotations = () =>
  intercept((method, path, body) => (isRotation(method, path, body) ? down() : null));

/** The AD documents were sealed under before the version was bound. */
const adForVaultDocUnbound = (name: string) => bytes(`${name}\x0b`);

const proposal = (id: string, target: string | null): Proposal =>
  ({
    proposal_id: id,
    pairing_id: "pair_x",
    target_note_id: target,
    base_snapshot_id: null,
    body_ciphertext: "",
    status: "pending",
    created_at: "2026-10-10T00:00:00Z",
  }) as unknown as Proposal;

/** The note's head, off the server. `byPerson`: they opened it. */
const read = (t: Transport, note: NoteRef, byPerson = false) =>
  t.notes.readBody(note.note_id, { fresh: true, opened: byPerson });

/** A save of `note` on top of what was `seen`. */
const save = (t: Transport, note: NoteRef, seen: Read, body = "after", typedOn?: string) =>
  t.notes.patchBody(note.note_id, {
    body,
    opCount: seen.opCount,
    previousSnapshotId: seen.snapshotId,
    ...(typedOn === undefined ? {} : { typedOn }),
  });

const folderNames = async (t: Transport) =>
  (await t.folders.dirs.list()).map((f) => f.folder_path).sort();
const ruleNames = async (t: Transport) =>
  (await t.folders.settings.list()).map((r) => r.folder_path).sort();
const listedNote = async (t: Transport, noteId: string) =>
  (await t.notes.list()).find((n) => n.note_id === noteId);

/** Fake time, for a store that hangs. Put back after each test. */
const fakeClock = () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });

/** Runs the clock until `done`, past one deadline of the record and no further.
 *  WebCrypto and argon2id run on their own clock: time counts from when the store
 *  is first `asked`. */
async function runClock(asked: () => boolean, done: () => boolean) {
  const turn = () => new Promise((r) => setImmediate(r));
  for (let i = 0; i < 100000 && !asked(); i++) await turn();
  for (let i = 0; i < 7 && !done(); i++) {
    await vi.advanceTimersByTimeAsync(1000);
    for (let j = 0; j < 50 && !done(); j++) await turn();
  }
  expect(done()).toBe(true);
}

describe("the device record", () => {
  let server: FakeServer;
  let store: Store;
  let accountKey: Promise<Uint8Array> | null;
  const pages: Transport[] = [];

  /** A page of this browser: every page on one store is the same device. */
  async function page(on: Store | null = store): Promise<Transport> {
    const t = makeHttpTransport({ deviceBackend: on });
    await t.unlock(SECRET);
    pages.push(t);
    return t;
  }
  const otherDevice = () => page(createMemoryStore());

  const approve = (t: Transport, fill: number, id: string) => approveBridge(server, t, fill, id);

  /** Derived once a test: argon2id is slow. */
  function contentKey() {
    accountKey ??= contentKeyOn(server);
    return accountKey;
  }
  const sharedKey = async (version: number) => sharedKeyFor(await contentKey(), version);

  /** A vault of its own, where the account unlocked can change under it. */
  function bareVault(fill: number, accountId: string) {
    let key = new Uint8Array(32).fill(fill);
    let account = accountId;
    const vault = createSealedVault({
      api: createApiClient(),
      getKey: () => key,
      getAccountId: () => account,
      deviceBackend: store,
    });
    /** A lock, and another account's unlock. */
    const become = (nextFill: number, next: string) => {
      vault.clear();
      key = new Uint8Array(32).fill(nextFill);
      account = next;
    };
    return { vault, become };
  }

  /** A vault document as the server holds it, to serve again later. */
  const held = (name: DocName): Doc => ({ ...(server.docs.get(name) as Doc) });
  const versionOf = (name: DocName) => server.docs.get(name)?.version ?? 0;
  const serve = (name: DocName, doc: Doc | null) =>
    doc ? server.docs.set(name, doc) : server.docs.delete(name);

  function rowOf(note: NoteRef) {
    const row = server.notes.get(note.note_id);
    if (!row) throw new Error("no row");
    return row;
  }
  const serverBridge = (id: string) => server.bridges.find((b) => b.bridge_id === id);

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

  /** The server and a connected bridge list the note under shared key 1, at `path`. */
  async function forgeRow(note: NoteRef, path = "work/a") {
    const row = rowOf(note);
    row.meta = encryptEnvelope(
      encodeMeta({ path, frontmatter: {}, structure: null }),
      await sharedKey(1),
      adForNoteMeta(note.note_id),
    );
    row.seal_key = 1;
    row.access = "shared";
  }

  /** And its head, with text of the bridge's. */
  async function forgeHead(note: NoteRef, snapshotId = FORGED_HEAD) {
    rowOf(note).snapshot = {
      snapshot_id: snapshotId,
      payload: encryptEnvelope(
        bytes("forged"),
        await sharedKey(1),
        adForSnapshot(note.note_id, snapshotId),
      ),
      op_count: 0,
      seal_key: 1,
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

  /** The shared key versions wrapped for this bridge, in the batches sent. */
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

  const changesSent = () => server.calls.filter((c) => c.method !== "GET" && c.method !== "HEAD");
  const accepts = () => server.calls.filter((c) => /\/accept$/.test(c.path));

  /** `work` is shared, with a note in it. */
  async function sharedNote() {
    const t = await page();
    await t.folders.settings.set("work", "shared");
    const note = await t.notes.createNote({ body: "x", path: "work/a" });
    return { t, note };
  }

  beforeEach(() => {
    server = installFakeServer(KDF);
    server.requireExactBridges();
    store = createMemoryStore();
    accountKey = null;
  });
  afterEach(() => {
    vi.useRealTimers();
    for (const t of pages.splice(0)) t.lock();
    vi.restoreAllMocks();
  });

  describe("a server put back to before a Disconnect", () => {
    it.each([
      { where: "after a reload", first: "shared" },
      { where: "in a tab that never saw the key move", first: "shared" },
      { where: "in the session that saw the key move", first: "private" },
    ] as const)("$where, sharing is refused and private work goes on", async ({ where, first }) => {
      const { t: before, note } = await sharedNote();
      await before.folders.settings.set("other", "shared");
      const mine = await before.notes.createNote({ body: "p", path: "own/a" });
      const gone = await approve(before, 0x12, "breq_gone");
      const restore = backup();
      const otherTab = await page();
      await otherTab.notes.list();
      await before.bridges.revoke(gone.bridge_id);
      expect(server.sharedKeyVersion()).toBe(2);
      const sawItMove = where === "in the session that saw the key move";
      const seen = sawItMove ? await read(before, note) : null;
      restore();
      let t = sawItMove ? before : otherTab;
      if (where === "after a reload") {
        before.lock();
        otherTab.lock();
        t = await page();
      }
      server.calls.length = 0;

      const sharingIsRefused = async () => {
        await expect(t.notes.createNote({ body: "new", path: "work/new" })).rejects.toThrow(
          /older shared key/,
        );
        await t.folders.settings.list();
        const on = seen ?? (await read(t, note));
        await expect(save(t, note, on)).rejects.toMatchObject(forPerson(/Re-secure sharing/));
        // Refused inside a sharing write, by the gate, not by the save's own check.
        await expect(t.folders.settings.set("more", "shared")).rejects.toMatchObject(
          forPerson(/Re-secure sharing/),
        );
        // A rule taken off is a sharing edit too: the rules served may be a replay.
        for (const level of [null, "private"] as const) {
          await expect(t.folders.settings.set("work", level)).rejects.toThrow(/Re-secure sharing/);
        }
        await expect(approve(t, 0x23, "breq_new")).rejects.toThrow(/Re-secure sharing/);
        expect(server.bridges.some((b) => b.label === "breq_new")).toBe(false);
        expect(sharedSeals()).toEqual([]);
      };
      const privateWorkGoesOn = async () => {
        await t.notes.updateMetadata(mine.note_id, { path: "own/b" });
        await t.notes.delete(mine.note_id);
        await t.notes.restore(mine.note_id);
        await t.notes.purge(mine.note_id);
        expect(server.notes.has(mine.note_id)).toBe(false);

        const made = await t.notes.createNote({ body: "mine", path: "private/x" });
        expect(rowOf(made).seal_key).toBe(0);
        await t.notes.updateMetadata(made.note_id, { path: "private/y" });
        expect((await listedNote(t, made.note_id))?.path).toBe("private/y");
        await t.folders.dirs.create("private");
        await t.folders.dirs.move("private", "elsewhere");
        expect((await listedNote(t, made.note_id))?.path).toBe("elsewhere/y");
        await t.notes.delete(made.note_id);
        await t.notes.purge(made.note_id);
        expect(server.notes.has(made.note_id)).toBe(false);
        expect(sharedSeals()).toEqual([]);
      };
      const steps = [sharingIsRefused, privateWorkGoesOn];
      if (first === "private") steps.reverse();
      for (const step of steps) await step();
    });

    it("a save reads again before it refuses, so a server back on its feet costs nothing", async () => {
      const { t, note } = await sharedNote();
      const gone = await approve(t, 0x25, "breq_gone");
      await t.bridges.revoke(gone.bridge_id);
      const seen = await read(t, note);
      const now = server.sharedKeyVersion();
      server.setSharedKeyVersion(now - 1);
      await t.folders.settings.list();
      server.setSharedKeyVersion(now);
      await save(t, note, seen);
      expect(rowOf(note).snapshot.seal_key).toBe(now);
    });

    it("while refused, a folder move sends no rules", async () => {
      const t = await page();
      await t.folders.dirs.create("x");
      await t.folders.settings.set("work", "shared");
      await approve(t, 0xac, "breq_y");
      const old = held("bridges");
      await t.folders.settings.set("more", "shared");
      await approve(t, 0xad, "breq_z");
      await t.bridges.sharingBlocked();
      serve("bridges", old);
      expect(await t.bridges.sharingBlocked()).toBe("older_key");
      server.calls.length = 0;
      await t.folders.dirs.move("x", "y");
      const batches = server.calls.filter(({ path }) => path === "/notes/batch");
      expect(batches.flatMap(({ body }) => docsIn(body))).toEqual(["folders"]);
    });

    it("while refused, an edit that leaves a shared note where it is does not take it private", async () => {
      const { t, note } = await sharedNote();
      await approve(t, 0xb6, "breq_1");
      await t.bridges.sharingBlocked();
      serve("access_rules", null);
      expect(await t.bridges.sharingBlocked()).toBe("older_key");
      await expect(
        t.notes.updateMetadata(note.note_id, { frontmatter: { a: "1" } }),
      ).rejects.toThrow(/older shared key/);
      expect(rowOf(note)).toMatchObject({ access: "shared", seal_key: 1 });
    });
  });

  describe("vault documents replayed, hidden or damaged", () => {
    it("each of the four blocks sharing while it is hidden or older, and no longer", async () => {
      const t = await page();
      const change = async (n: number) => {
        await t.folders.dirs.create(`dir${n}`);
        await t.folders.settings.set(`rule${n}`, "shared");
        await approve(t, 0xa0 + n, `breq_${n}`);
      };
      await change(1);
      const old = new Map(DOC_NAMES.map((name) => [name, held(name)]));
      await change(2);
      expect(await t.bridges.sharingBlocked()).toBeNull();
      for (const name of DOC_NAMES) {
        const now = held(name);
        for (const [how, served] of [
          ["hidden", null],
          ["older", old.get(name) as Doc],
        ] as const) {
          serve(name, served);
          expect(await t.bridges.sharingBlocked(), `${name} ${how}`).toBe("older_key");
          serve(name, now);
          expect(await t.bridges.sharingBlocked(), `${name} back after ${how}`).toBeNull();
        }
      }
    });

    it.each([
      { how: "at their own number", newNumber: false, says: /Re-secure sharing/ },
      { how: "under the newest number", newNumber: true, says: /would not open/ },
    ])("after a reload, older rules served $how share nothing again", async ({
      newNumber,
      says,
    }) => {
      const { t: before, note } = await sharedNote();
      const old = (["access_rules", "shared_rules"] as const).map(
        (name) => [name, held(name)] as const,
      );
      await before.folders.settings.set("work", "private");
      expect(rowOf(note).seal_key).toBe(0);
      before.lock();
      const now = versionOf("access_rules");
      for (const [name, doc] of old) serve(name, newNumber ? { ...doc, version: now } : doc);
      server.calls.length = 0;
      const t = await page();
      if (!newNumber) {
        await t.notes.list();
        await vi.waitFor(() => expect(rowOf(note).seal_key).toBe(0));
      }

      await expect(t.notes.createNote({ body: "new", path: "work/new" })).rejects.toThrow(says);
      await expect(t.folders.settings.set("work", "trusted")).rejects.toThrow(says);
      expect(rowOf(note).seal_key).toBe(0);
      expect(sharedSeals()).toEqual([]);
    });

    it("a document that will not open blocks a shared save, and Settings says so", async () => {
      const { t, note } = await sharedNote();
      const spare = await t.notes.createNote({ body: "y", path: "own/a" });
      const seen = await read(t, note);
      const old = held("access_rules");
      await t.folders.settings.set("more", "shared");
      serve("access_rules", { ...old, version: versionOf("access_rules") });
      // A write that reduces sharing reads leniently, and goes on.
      await t.notes.delete(spare.note_id);
      expect(await t.bridges.sharingBlocked()).toBe("older_key");
      server.calls.length = 0;
      await expect(save(t, note, seen)).rejects.toThrow(/Re-secure sharing/);
      expect(sharedSeals()).toEqual([]);
    });

    it("a read with a document that will not open does not end a refusal", async () => {
      const { t, note } = await sharedNote();
      const spare = await t.notes.createNote({ body: "y", path: "own/a" });
      const seen = await read(t, note);
      const old = server.docs.has("folders") ? held("folders") : null;
      await t.folders.dirs.create("a");
      await t.folders.dirs.create("b");
      await t.folders.dirs.list();
      serve("folders", old);
      expect(await t.bridges.sharingBlocked()).toBe("older_key");
      // The same document, now junk under a number at its mark.
      serve("folders", { payload: "bm90IGFuIGVudmVsb3Bl", version: 2 });
      await t.notes.delete(spare.note_id);
      server.calls.length = 0;
      // The document's own refusal says Re-secure sharing too.
      await expect(save(t, note, seen)).rejects.toThrow(/older shared key/);
      expect(sharedSeals()).toEqual([]);
    });

    it("a batch's answer naming another version than it was bound to raises no mark", async () => {
      const t = await page();
      await t.folders.dirs.create("a");
      await t.folders.dirs.list();
      const honest = intercept(async (method, path, _body, send) => {
        if (!isBatch(method, path)) return null;
        const body = (await (await send()).json()) as { docs: Doc[] };
        return json(200, { ...body, docs: body.docs.map((d) => ({ ...d, version: 500 })) });
      });
      await t.folders.dirs.create("b");
      honest();
      expect(await t.bridges.sharingBlocked()).toBeNull();
    });

    it("a batch answered after another account unlocked marks nothing for that account", async () => {
      const { vault, become } = bareVault(1, "ACCOUNT-A");
      const rule = (access: "shared" | "private") => ({
        rules: [{ folder_path: "a-secret-folder", access, kind: "folder" as const }],
      });
      await vault.openRecord();
      await vault.mutate(() => rule("shared"));
      await vault.mutate(() => rule("private"));
      const { released, release } = latch();
      intercept(async (method, path) => {
        if (isBatch(method, path)) await released;
        return null;
      });
      const running = vault.mutate(() => rule("shared"));
      await wait(30);
      become(2, "ACCOUNT-B");
      await vault.openRecord();
      release();
      await running.catch(() => undefined);
      await wait(10);
      expect(vault.gate.docMark("access_rules")).toBe(0);
      expect(vault.gate.recordedRules().at).toBe(0);
    });

    it("a number a bridge sealed the rules for bridges at does not become a mark", async () => {
      const t = await page();
      await t.folders.settings.set("work", "shared");
      await t.bridges.sharingBlocked();
      t.lock();
      const honest = held("shared_rules");
      const version = 4_000_000_000;
      serve("shared_rules", {
        payload: encryptEnvelope(
          encodeRules([]),
          await sharedKey(1),
          adForVaultDoc("shared_rules", version),
        ),
        version,
      });
      const during = await page();
      await during.bridges.sharingBlocked();
      during.lock();
      serve("shared_rules", honest);
      const after = await page();
      expect(await after.bridges.sharingBlocked()).toBeNull();
      expect(await after.notes.createNote({ body: "n", path: "work/n" })).toBeTruthy();
    });
  });

  describe("a write over a replayed document does not launder it", () => {
    /** Another device disconnects C and its rotation is refused. This one then sees the
     *  document that still names C, one version below its mark, with C listed again. */
    async function replayNamingC() {
      const { t } = await sharedNote();
      const c = await approve(t, 0xb1, "breq_c");
      const e = await approve(t, 0xb2, "breq_e");
      const f = await approve(t, 0xb3, "breq_f");
      const k = await approve(t, 0xb4, "breq_k");
      const named = held("bridges");
      const other = await otherDevice();
      await other.notes.list();
      const allowRotations = refuseRotations();
      await other.bridges.revoke(c.bridge_id).catch(() => undefined);
      allowRotations();
      await t.bridges.sharingBlocked();
      serve("bridges", named);
      const row = serverBridge(c.bridge_id);
      if (row) row.revoked_at = null;
      expect(await t.bridges.sharingBlocked()).toBe("older_key");
      server.calls.length = 0;
      return { t, c, e, f, k };
    }

    /** The next batch with the pins lands, and the answer does not say so. */
    function answerPinWrite(how: "another version" | "an error" | "nothing") {
      let armed = true;
      intercept(async (method, path, body, send) => {
        if (!armed || !isBatch(method, path) || !docsIn(body).includes("bridges")) return null;
        const res = await send();
        if (res.status !== 200) return res;
        armed = false;
        if (how === "an error") return down();
        if (how === "nothing") throw new TypeError("network");
        const answer = (await res.json()) as { docs: Doc[] };
        return json(200, {
          ...answer,
          docs: answer.docs.map((d) => ({ ...d, version: d.version + 1000 })),
        });
      });
    }

    it.each([
      "what landed",
      "another version",
      "an error",
      "nothing",
    ] as const)("a Disconnect's pin write, answered with %s", async (how) => {
      const { t, c, e } = await replayNamingC();
      if (how !== "what landed") answerPinWrite(how);
      for (let i = 0; i < 2; i++) {
        await t.bridges.revoke(e.bridge_id).catch(() => undefined);
        expect(wrapsFor(c.bridge_id)).toEqual([]);
        if (how === "what landed") expect(await t.bridges.sharingBlocked()).toBe("older_key");
      }
      expect(await t.bridges.sharingBlocked()).toBe("older_key");
    });

    it("a private folder write", async () => {
      const t = await page();
      await t.folders.dirs.create("a");
      const old = held("folders");
      await t.folders.dirs.create("b");
      await t.folders.dirs.list();
      serve("folders", old);
      expect(await t.bridges.sharingBlocked()).toBe("older_key");
      await t.folders.dirs.create("c");
      expect(await t.bridges.sharingBlocked()).toBe("older_key");
    });

    it("the mark past it is on the record before the batch goes", async () => {
      const { t, e } = await replayNamingC();
      let answer: string | null | undefined;
      intercept(async (method, path, _body, send) => {
        if (answer !== undefined || !isBatch(method, path)) return null;
        answer = null;
        const landed = await send();
        const other = await page();
        answer = await other.bridges.sharingBlocked();
        return landed;
      });
      await t.bridges.revoke(e.bridge_id).catch(() => undefined);
      expect(answer).toBe("older_key");
    });

    it("the record's pins stay, so Re-secure does not offer the bridge it names", async () => {
      const { t, c, e, f, k } = await replayNamingC();
      await t.bridges.revoke(e.bridge_id).catch(() => undefined);
      await t.bridges.revoke(f.bridge_id).catch(() => undefined);
      const choices = await t.bridges.resecureChoices();
      expect(choices.find((x) => x.bridge_id === c.bridge_id)?.pinned).toBe(false);
      expect(choices.find((x) => x.bridge_id === k.bridge_id)?.pinned).toBe(true);
      server.calls.length = 0;
      await t.bridges.resecure(choices.filter((x) => x.pinned).map((x) => x.bridge_id));
      expect(wrapsFor(c.bridge_id)).toEqual([]);
      expect(wrapsFor(k.bridge_id)).toEqual([2]);
    });
  });

  describe("a Disconnect that did not land", () => {
    it.each([
      { what: "a shared save", pinWriteToo: false, where: "after a reload" },
      { what: "a new shared note", pinWriteToo: false, where: "after a reload" },
      { what: "a new shared note", pinWriteToo: true, where: "after a reload" },
      { what: "a shared save", pinWriteToo: false, where: "in another tab" },
    ])("$where, $what is refused until it lands (its pin write refused too: $pinWriteToo)", async ({
      what,
      pinWriteToo,
      where,
    }) => {
      const { t: before, note } = await sharedNote();
      const gone = await approve(before, 0x31, "breq_gone");
      const kept = await approve(before, 0x32, "breq_kept");
      const otherTab = where === "in another tab" ? await page() : null;
      const readThere = otherTab && (await read(otherTab, note));
      const landsAgain = intercept((method, path) =>
        isDelete(method, path) || (pinWriteToo && isBatch(method, path)) ? down() : null,
      );
      await expect(before.bridges.revoke(gone.bridge_id)).rejects.toThrow(/Disconnect it again/);
      landsAgain();
      if (!otherTab) before.lock();
      server.calls.length = 0;

      const t = otherTab ?? (await page());
      const shared =
        what === "a shared save"
          ? save(t, note, readThere ?? (await read(t, note)))
          : t.notes.createNote({ body: "new", path: "work/new" });
      await expect(shared).rejects.toMatchObject(forPerson(/Disconnect it again/));
      expect(sharedSeals()).toEqual([]);
      if (!pinWriteToo) {
        const row = (await t.bridges.list()).find((b) => b.bridge_id === gone.bridge_id);
        expect(row).toMatchObject({ revoke_unconfirmed: true });
      }
      expect(wrapsFor(gone.bridge_id)).toEqual([]);
      // A retry that lands pays the rotation, for the bridge that stayed only.
      await t.bridges.revoke(gone.bridge_id);
      expect(wrapsFor(gone.bridge_id)).toEqual([]);
      expect(wrapsFor(kept.bridge_id)).toEqual([2]);
    });

    it("is on the record before its first request of any kind, and before the DELETE", async () => {
      const t = await page();
      await t.folders.settings.set("work", "shared");
      const gone = await approve(t, 0x34, "breq_gone");
      const pending: Record<string, boolean | undefined> = {};
      let checking = false;
      intercept(async (method) => {
        const at = method === "DELETE" ? "DELETE" : "first";
        if (checking || at in pending) return null;
        checking = true;
        // A page opened at this very moment already knows.
        const rows = await (await page()).bridges.list();
        pending[at] = rows.find((b) => b.bridge_id === gone.bridge_id)?.revoke_unconfirmed;
        checking = false;
        return null;
      });
      await t.bridges.revoke(gone.bridge_id);
      expect(pending).toEqual({ first: true, DELETE: true });
    });

    it.each([
      { tab: "a tab that knows of both", clicks: 2 },
      { tab: "a tab that knows of the first alone", clicks: 1 },
    ])("a landing does not end a later click: pending after the first lands in $tab", ({
      clicks,
    }) => {
      const g = createSealGate({ getAccountId: () => "A" });
      const owner = g.owner();
      owner.revoke("a");
      owner.revoke("a");
      owner.absorb({
        ...owner.record(),
        revoked: new Map([
          ["a", { clicked: clicks, asked: clicks, landed: 1, refused: false, taken: false }],
        ]),
      });
      expect(g.owner().pendingRevokes().includes("a")).toBe(true);
    });
  });

  describe("a rotation owed", () => {
    it.each([
      "after a reload",
      "in another tab",
    ])("%s, a save pays it first: nothing goes under the old key", async (where) => {
      const { t: before, note } = await sharedNote();
      const gone = await approve(before, 0x41, "breq_gone");
      const kept = await approve(before, 0x42, "breq_kept");
      const otherTab = where === "in another tab" ? await page() : null;
      const seen = otherTab ? await read(otherTab, note) : null;
      const allowRotations = refuseRotations();
      await expect(before.bridges.revoke(gone.bridge_id)).rejects.toThrow();
      if (!otherTab) {
        allowRotations();
        before.lock();
      }
      server.calls.length = 0;

      const t = otherTab ?? (await page());
      if (otherTab && seen) {
        // Its first save, with the rotation still refused.
        await save(t, note, seen).catch(() => undefined);
        expect(sharedSeals().filter((s) => s === "patch:1")).toEqual([]);
        allowRotations();
        server.calls.length = 0;
      }
      await save(t, note, seen ?? (await read(t, note))).catch(() => undefined);
      expect(sharedSeals().filter((s) => s === "patch:1")).toEqual([]);
      expect(server.sharedKeyVersion()).toBe(2);
      expect(wrapsFor(gone.bridge_id)).toEqual([]);
      expect(wrapsFor(kept.bridge_id)).toEqual([2]);
    });

    it.each([
      1, 2, 3, 4, 5, 6,
    ])("no rotation goes on a record read that has just failed: read %i", async (failAt) => {
      const t = await page();
      await t.folders.settings.set("work", "shared");
      await approve(t, 0xa6, "breq_keep");
      const gone = await approve(t, 0xa7, "breq_gone");
      await t.notes.list();
      const realGet = store.get;
      let reads = 0;
      let armed = false;
      let lastFailed = false;
      let wentOnFailure = false;
      store.get = (k) => {
        lastFailed = armed && ++reads === failAt;
        return lastFailed ? Promise.reject(new Error("gone")) : realGet(k);
      };
      intercept((method, path, body) => {
        if (method === "DELETE") armed = true;
        if (isRotation(method, path, body) && lastFailed) wentOnFailure = true;
        return null;
      });
      await t.bridges.revoke(gone.bridge_id).catch(() => undefined);
      expect(wentOnFailure).toBe(false);
    });
  });

  describe("a note quarantined because its head would not open", () => {
    it.each([
      "a reload",
      "a lock",
      "another tab",
    ])("%s does not end it, and the person's rule that decides it does", async (after) => {
      const { t: first, note } = await sharedNote();
      const otherTab = after === "another tab" ? await page() : null;
      if (otherTab) await otherTab.notes.list();
      const seen = otherTab ? await read(otherTab, note) : null;
      const row = rowOf(note);
      const head = row.snapshot.payload;
      row.snapshot.payload = "junk";
      await first.folders.settings.set("work", "private");
      row.snapshot.payload = head;
      expect(rowOf(note).seal_key).toBe(1);

      if (!otherTab) first.lock();
      if (after === "a lock") await first.unlock(SECRET);
      const t = otherTab ?? (after === "a lock" ? first : await page());
      if (!otherTab) await t.notes.list();
      server.calls.length = 0;
      await expect(save(t, note, seen ?? (await read(t, note)))).rejects.toThrow(
        /could not be opened/,
      );
      expect(sharedSeals()).toEqual([]);

      await t.folders.settings.set("work", "shared");
      t.lock();
      const later = await page();
      await later.notes.list();
      await save(later, note, await read(later, note));
      expect(rowOf(note).snapshot.seal_key).toBe(1);
    });
  });

  describe("a note last seen private, listed under a shared key a connected bridge holds", () => {
    /** The rules share nothing here, and this page has not read the note's text. */
    async function forged(t: Transport) {
      const note = await t.notes.createNote({ body: "secret", path: "own/a" });
      await t.notes.list();
      await forgeRow(note);
      await t.notes.list();
      server.calls.length = 0;
      return note;
    }

    /** The note is open in the editor, and then its row and its head are forged. */
    async function openThenForged(t: Transport) {
      // Shared, or a list's access check would take the forged row back.
      await t.folders.settings.set("work", "shared");
      const note = await t.notes.createNote({ body: "secret", path: "own/a" });
      await t.notes.list();
      const seen = await read(t, note);
      await forgeRow(note);
      await forgeHead(note);
      await t.notes.list();
      server.calls.length = 0;
      return { note, seen };
    }

    it.each([
      "in the page that saw it",
      "after a reload",
    ])("%s, an accept does not go under the shared key", async (where) => {
      let t = await page();
      const note = await forged(t);
      if (where === "after a reload") {
        t.lock();
        t = await page();
        await t.notes.list();
        server.calls.length = 0;
      }
      server.acceptsFor(note.note_id);
      await expect(
        t.proposals.accept({
          proposal: proposal("prop_1", note.note_id),
          body: "private edit",
        } as never),
      ).rejects.toThrow(/sharing changed/);
      expect(sharedSeals()).toEqual([]);
      const keys = accepts().map(
        ({ body }) => (body?.materialized_snapshot as { seal_key: number }).seal_key,
      );
      expect(keys.every((k) => k === 0)).toBe(true);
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
      expect(rowOf(note)).toMatchObject({ seal_key: 0, access: "private" });
      expect(sharedSeals()).toEqual([]);
    });

    it("a rotation does not carry a private head onto the next key", async () => {
      const t = await page();
      await t.folders.settings.set("work", "shared");
      const gone = await approve(t, 0x61, "breq_gone");
      const note = await forged(t);
      await expect(t.bridges.revoke(gone.bridge_id)).rejects.toThrow();
      expect(sharedSeals().filter((s) => s.startsWith("reseal"))).toEqual([]);
      expect(rowOf(note).snapshot.seal_key).toBe(0);
    });

    it.each<{
      readonly what: string;
      readonly run: (t: Transport, note: NoteRef, bridgeId: string) => Promise<unknown>;
    }>([
      {
        what: "a search warm-up reading its head",
        run: async (t) => {
          t.notes.prepareSearch();
          await vi.waitFor(() =>
            expect(server.calls.some(({ path }) => path === "/notes/heads")).toBe(true),
          );
          await vi.waitFor(async () => {
            await wait(5);
            expect((await t.notes.search("forged")).notes).toHaveLength(1);
          });
        },
      },
      {
        what: "a read not to open it, as an export",
        run: (t, note) => t.notes.readBody(note.note_id, { fresh: true }),
      },
      {
        what: "a rotation moving the forged row",
        run: async (t, note, bridgeId) => {
          await t.bridges.revoke(bridgeId);
          expect(rowOf(note).seal_key).toBe(2);
          await t.notes.list();
        },
      },
    ])("$what does not end the private mark", async ({ run }) => {
      const t = await page();
      const gone = await approve(t, 0x91, "breq_gone");
      const { note, seen } = await openThenForged(t);
      await run(t, note, gone.bridge_id);
      server.calls.length = 0;
      await save(t, note, seen, "my private text").catch(() => undefined);
      expect(sharedSeals()).toEqual([]);
    });

    it.each([
      { what: "in a page that never read it", unread: true, warm: false },
      { what: "read as private before", unread: false, warm: false },
      { what: "already cached by a warm-up", unread: false, warm: true },
    ])("the person opening the forged head, $what, ends the private mark, and that is what they see", async ({
      unread,
      warm,
    }) => {
      const t = await page();
      const note = unread ? await forged(t) : (await openThenForged(t)).note;
      if (unread) await forgeHead(note);
      if (warm) await t.notes.search("forged");
      const seen = await t.notes.readBody(note.note_id, { fresh: !warm, opened: true });
      expect(seen.body).toBe("forged");
      await save(t, note, seen, "edit");
      expect(sharedSeals()).toEqual(["patch:1"]);
    });

    it.each([
      "another head",
      "the same head",
    ])("text typed while it was private is not sealed under its key after opening %s there", async (which) => {
      const t = await page();
      const note = await forged(t);
      // Typed on the head this page read under the content key.
      const typedOn = (await read(t, note)).snapshotId as string;
      const servedAs = which === "the same head" ? typedOn : FORGED_HEAD;
      await forgeHead(note, servedAs);
      const seen = await read(t, note, true);
      expect(seen.snapshotId).toBe(servedAs);
      server.calls.length = 0;

      await expect(
        save(t, note, seen, "typed while it was private", typedOn),
      ).rejects.toMatchObject({
        message: expect.stringMatching(/typed while the note was private/),
      });
      expect(sharedSeals()).toEqual([]);

      // Text typed on what the person read there goes on as before.
      if (which === "another head") {
        await save(t, note, seen, "typed on what bridges can read", servedAs);
        expect(sharedSeals()).toEqual(["patch:1"]);
      }
    });

    it("a warm-up does not make a text read under key 0 pass as read under the shared key", async () => {
      const t = await page();
      const note = await t.notes.createNote({ body: "private", path: "a/n" });
      await t.notes.list();
      const oldMeta = rowOf(note).meta;
      await t.notes.updateMetadata(note.note_id, { path: "own/n" });
      await t.folders.settings.set("a", "shared");
      await t.notes.list();
      const seen = await read(t, note, true);
      // One old row, under the content key, in a folder shared since.
      rowOf(note).meta = oldMeta;
      await t.notes.list();
      // Then the row and head a connected bridge sealed.
      await forgeRow(note, "a/z");
      await forgeHead(note);
      await t.notes.list();
      await t.notes.search("forged");
      server.calls.length = 0;
      await save(t, note, { ...seen, opCount: seen.opCount + 1 }, "typed").catch(() => undefined);
      expect(sharedSeals()).toEqual([]);
    });

    it("an accept after another device shared the note's folder lands under the shared key with no re-open", async () => {
      const t = await page();
      const note = await t.notes.createNote({ body: "x", path: "work/a" });
      await t.notes.list();
      await read(t, note);
      await (await otherDevice()).folders.settings.set("work", "shared");
      expect(rowOf(note).seal_key).toBe(1);

      server.acceptsFor(note.note_id);
      await t.proposals.accept({
        proposal: proposal("prop_1", note.note_id),
        body: "accepted",
      } as never);
      const stored = rowOf(note).snapshot;
      expect(stored.seal_key).toBe(1);
      expect(
        opened(
          stored.payload as string,
          await sharedKey(1),
          adForSnapshot(note.note_id, stored.snapshot_id as string),
        ),
      ).toBe("accepted");
    });

    it("a folder move does not leave behind a note it may not write, and says so", async () => {
      const here = await page();
      await here.folders.dirs.create("share");
      await here.folders.settings.set("share", "shared");
      const n = await here.notes.createNote({ body: "mine", path: "own/n" });
      await here.notes.list();
      const other = await otherDevice();
      await other.notes.list();
      // A move alone keeps a private note private, so it is shared first.
      await other.folders.settings.set("own/n", "shared", "file");
      await other.notes.updateMetadata(n.note_id, { path: "share/n" });
      await here.notes.list();
      await expect(here.folders.dirs.move("share", "share2")).rejects.toThrow(/Open it, then/);
      expect(await here.folders.settings.list()).toContainEqual(
        expect.objectContaining({ folder_path: "share", access: "shared" }),
      );
      await read(here, n, true);
      await here.folders.dirs.move("share", "share2");
      expect((await listedNote(here, n.note_id))?.path).toBe("share2/n");
    });
  });

  describe("a device that cannot keep its record", () => {
    it.each<{ readonly what: string; readonly backend: () => Store | null }>([
      { what: "with no browser storage", backend: () => null },
      {
        what: "whose storage takes no write",
        backend: () => ({
          ...createMemoryStore(),
          set: () => Promise.reject(new Error("quota")),
        }),
      },
    ])("$what: shared writes are refused and private work goes on", async ({ backend }) => {
      const { t: a, note } = await sharedNote();
      const gone = await approve(a, 0x72, "breq_gone");
      // A page each, since none of them keeps a record: what one did helps no other.
      const device = () => page(backend());
      const listed = async () => {
        const t = await device();
        await t.notes.list();
        return t;
      };
      server.calls.length = 0;

      const t = await device();
      await expect(t.folders.settings.set("more", "shared")).rejects.toMatchObject(
        forPerson(/browser storage/),
      );
      const made = await t.notes.createNote({ body: "mine", path: "own/z" });
      expect(rowOf(made).seal_key).toBe(0);
      await t.notes.updateMetadata(made.note_id, { path: "own/z2" });
      await t.notes.delete(made.note_id);
      await expect(approve(t, 0x71, "breq_x")).rejects.toThrow(/browser storage/);
      expect(server.bridges.map((b) => b.bridge_id)).toEqual([gone.bridge_id]);

      const working = await device();
      for (const path of ["own/a", "own/b", "own/c"]) {
        await expect(working.notes.createNote({ body: "mine", path })).resolves.toBeTruthy();
        expect(working.isUnlocked()).toBe(true);
      }
      await expect(working.bridges.sharingBlocked()).resolves.toBe("no_record");

      // Another page shared this note: never under memory alone.
      const saving = await listed();
      const seen = await read(saving, note);
      await expect(save(saving, note, seen)).rejects.toMatchObject(forPerson(/browser storage/));
      expect(sharedSeals()).toEqual([]);

      await expect((await listed()).bridges.resecure([])).rejects.toThrow(/browser storage/);
      expect(server.sharedKeyVersion()).toBe(1);

      // A Disconnect still goes, and nothing is wrapped.
      const leaving = await listed();
      await expect(leaving.bridges.revoke(gone.bridge_id)).rejects.toThrow(/browser storage/);
      expect(serverBridge(gone.bridge_id)?.revoked_at).not.toBeNull();
      expect(wrapsFor(gone.bridge_id)).toEqual([]);
    });

    it("a store that starts refusing writes refuses shared writes from then on", async () => {
      const t = await page();
      await t.folders.settings.set("work", "shared");
      store.set = () => Promise.reject(new Error("quota"));
      server.calls.length = 0;
      await expect(t.notes.createNote({ body: "n", path: "work/n" })).resolves.toBeTruthy();
      expect(await approve(t, 0x73, "breq_gone").catch(() => null)).toBeNull();
      expect(sharedSeals().filter((s) => s.startsWith("reseal"))).toEqual([]);
    });

    it("a store that hangs is asked once in a while, and a rename does not wait on each", async () => {
      fakeClock();
      const t = await page();
      const mine = await t.notes.createNote({ body: "p", path: "own/a" });
      let asked = 0;
      store.get = () => {
        asked += 1;
        return new Promise(() => undefined);
      };
      let done = false;
      void t.notes.updateMetadata(mine.note_id, { path: "own/b" }).then(
        () => {
          done = true;
        },
        () => undefined,
      );
      await runClock(
        () => asked > 0,
        () => done,
      );
      expect(asked).toBe(1);
    });

    it("one account's hung store does not leave the next account unrefused", async () => {
      const realGet = store.get;
      const { vault, become } = bareVault(1, "ACCOUNT-A");
      let asked = false;
      store.get = () => {
        asked = true;
        return new Promise(() => undefined);
      };
      fakeClock();
      let done = false;
      void vault.openRecord().then(() => {
        done = true;
      });
      await runClock(
        () => asked,
        () => done,
      );
      expect(vault.gate.blocked()?.code).toBe("no_record");
      // B's own store answers, inside A's quiet time. Its lock is its own record's.
      store.get = realGet;
      become(2, "ACCOUNT-B");
      const { vault: seeded } = bareVault(2, "ACCOUNT-B");
      seeded.gate.owner().revoke("pair_b");
      await seeded.syncRecord();
      await vault.openRecord();
      expect(vault.gate.owner().pendingRevokes().includes("pair_b")).toBe(true);
    });
  });

  describe("Re-secure sharing", () => {
    it("moves past the mark in one step, wraps for the bridges kept, and re-pins from the record", async () => {
      const { t: before, note } = await sharedNote();
      const keep = await approve(before, 0x81, "breq_keep");
      const gone = await approve(before, 0x82, "breq_gone");
      const restore = backup();
      // Each move is told, so an Undo the new key would refuse is offered no more.
      const moves: number[] = [];
      before.onSharedKeyMoved((version) => moves.push(version));
      await before.bridges.revoke(gone.bridge_id);
      await before.folders.settings.set("more", "shared");
      const rulesFloor = versionOf("access_rules");
      before.lock();
      restore();
      server.calls.length = 0;

      const t = await page();
      t.onSharedKeyMoved((version) => moves.push(version));
      await t.notes.list();
      await t.bridges.resecure([keep.bridge_id]);
      expect(moves).toEqual([2, 3]);

      // Past this device's mark of 2: one step, so nothing went under a key the
      // disconnected bridge holds.
      expect(server.sharedKeyVersion()).toBe(3);
      expect(sharedSeals().filter((s) => s !== "reseal:3")).toEqual([]);
      expect(wrapsFor(keep.bridge_id)).toEqual([3]);
      expect(wrapsFor(gone.bridge_id)).toEqual([]);
      expect(rowOf(note).seal_key).toBe(3);
      expect(serverBridge(gone.bridge_id)?.revoked_at).not.toBeNull();
      // The rules the device last held, above its mark, not the ones served.
      expect(versionOf("access_rules")).toBeGreaterThan(rulesFloor);
      expect(await t.folders.settings.list()).toContainEqual(
        expect.objectContaining({ folder_path: "more", access: "shared" }),
      );
      // Shared work runs again.
      const made = await t.notes.createNote({ body: "new", path: "work/new" });
      expect(rowOf(made).seal_key).toBe(3);
    });

    it("a bridge not kept is disconnected first, and a Disconnect that fails stops it", async () => {
      const t = await page();
      await t.folders.settings.set("work", "shared");
      const keep = await approve(t, 0x84, "breq_keep");
      await approve(t, 0x85, "breq_drop");
      intercept((method, path) => (isDelete(method, path) ? down() : null));
      server.calls.length = 0;
      await expect(t.bridges.resecure([keep.bridge_id])).rejects.toThrow(/Disconnect it again/);
      expect(wrapsFor(keep.bridge_id)).toEqual([]);
      expect(server.sharedKeyVersion()).toBe(1);
    });

    it("a row with no pin on this device cannot be kept", async () => {
      const t = await page();
      await t.folders.settings.set("work", "shared");
      const keep = await approve(t, 0x86, "breq_keep");
      server.injectBridge(bridgeKey(0x87).b64);
      await t.bridges.resecure([keep.bridge_id, "pair_injected"]);
      expect(wrapsFor("pair_injected")).toEqual([]);
      expect(serverBridge("pair_injected")?.revoked_at).not.toBeNull();
    });

    it("does not raise a private note on its record's old rule", async () => {
      const first = await page();
      await first.folders.settings.set("zzz", "shared");
      const oldRules = held("access_rules");
      await first.folders.settings.set("work", "shared");
      const bridge = await approve(first, 0x94, "breq_b");
      const note = await first.notes.createNote({ body: "text", path: "work/a" });
      await first.notes.list();
      first.lock();
      const other = await otherDevice();
      await other.notes.list();
      await other.folders.settings.set("work", "private");
      expect(rowOf(note).seal_key).toBe(0);
      other.lock();
      serve("access_rules", oldRules);
      const t = await page();
      await t.notes.list();
      await t.bridges.resecure([bridge.bridge_id]);
      expect(rowOf(note)).toMatchObject({ seal_key: 0, access: "private" });
    });

    const asItWas = (old: Doc) => old;
    const renumbered = (old: Doc, now: number) => ({ ...old, version: now });
    const numberedAbove = (old: Doc, now: number) => ({ ...old, version: now + 10 });
    const hidden = () => null;
    it.each<{
      readonly what: string;
      readonly doc: DocName | null;
      readonly as: (old: Doc, now: number) => Doc | null;
      /** This page reads what is served before it re-secures. */
      readonly seen: boolean;
    }>([
      { what: "older bridges, own number", doc: "bridges", as: asItWas, seen: true },
      { what: "older bridges, newest number", doc: "bridges", as: renumbered, seen: false },
      { what: "bridges hidden", doc: "bridges", as: hidden, seen: false },
      { what: "older rules, own number", doc: "access_rules", as: asItWas, seen: true },
      { what: "older rules, newest number", doc: "access_rules", as: renumbered, seen: false },
      { what: "older folders, own number", doc: "folders", as: asItWas, seen: false },
      { what: "older folders, newest number", doc: "folders", as: renumbered, seen: false },
      { what: "older folders, above the mark", doc: "folders", as: numberedAbove, seen: false },
      { what: "notes out of date on this page", doc: null, as: asItWas, seen: false },
    ])("strands no kept bridge, rule or folder: $what", async ({ doc, as, seen }) => {
      const t = await page();
      await t.folders.dirs.create("declared");
      await t.folders.settings.set("work", "shared");
      const note = await t.notes.createNote({ body: "x", path: "work/a" });
      const kept = [await approve(t, 0x95, "breq_keep")];
      const folders = ["declared"];
      const rules = ["work"];
      await t.bridges.sharingBlocked();
      const old = doc && held(doc);
      // Its own write last, and no read after it: any other request here reads the
      // documents, which would record what the write itself must.
      if (doc === "folders") {
        await t.folders.dirs.create("later");
        folders.push("later");
      } else if (doc === "access_rules") {
        await t.folders.settings.set("more", "shared");
        rules.unshift("more");
      } else if (doc === "bridges") {
        kept.push(await approve(t, 0x96, "breq_more"));
      }
      if (doc && old) serve(doc, as(old, versionOf(doc)));
      else server.bumpVersion(note.note_id);
      if (seen) await t.bridges.sharingBlocked();
      const keptIds = kept.map((b) => b.bridge_id);

      await t.bridges.resecure(keptIds);

      for (const id of keptIds) expect(wrapsFor(id)).toEqual([2]);
      expect(rowOf(note).seal_key).toBe(2);
      // In the page that did it, and after a reload.
      for (const when of ["now", "reloaded"]) {
        const on = when === "now" ? t : await page();
        expect(await on.bridges.sharingBlocked()).toBeNull();
        const made = await on.notes.createNote({ body: "n", path: `work/${when}` });
        expect(rowOf(made).seal_key).toBe(2);
        expect(await ruleNames(on)).toEqual(rules);
        expect(await folderNames(on)).toEqual(folders);
        const pinned = (await on.bridges.resecureChoices()).filter((c) => c.pinned);
        expect(pinned.map((c) => c.bridge_id)).toEqual(keptIds);
        on.lock();
      }
    });

    it("does not follow a number far ahead, of the shared key or a document, and lands once it is gone", async () => {
      const t = await page();
      await t.folders.settings.set("work", "shared");
      const keep = await approve(t, 0xa1, "breq_keep");
      await t.bridges.sharingBlocked();
      server.setSharedKeyVersion(0xfffffffe);
      await expect(t.bridges.resecure([keep.bridge_id])).rejects.toThrow(/far ahead/);
      server.setSharedKeyVersion(1);

      serve("folders", { payload: "junk", version: 900000 });
      await expect(t.bridges.resecure([keep.bridge_id])).rejects.toThrow(/far ahead/);
      expect(versionOf("folders")).toBe(900000);
      serve("folders", null);

      await t.bridges.resecure([keep.bridge_id]);
      expect(server.sharedKeyVersion()).toBe(2);
    });

    it("a failed move past the server's number does not raise this device's floor", async () => {
      const t = await page();
      await t.folders.settings.set("work", "shared");
      const keep = await approve(t, 0xa2, "breq_keep");
      await t.bridges.sharingBlocked();
      server.setSharedKeyVersion(50);
      refuseRotations();
      await expect(t.bridges.resecure([keep.bridge_id])).rejects.toThrow();
      server.setSharedKeyVersion(1);
      t.lock();
      // Back to its real number: nothing about 50 was kept.
      const after = await page();
      expect(await after.bridges.sharingBlocked()).toBeNull();
    });

    it("a save during it is still refused while the server is behind", async () => {
      const { t, note } = await sharedNote();
      const keep = await approve(t, 0xa5, "breq_keep");
      const seen = await read(t, note);
      const old = held("access_rules");
      await t.folders.settings.set("more", "shared");
      serve("access_rules", old);
      await t.bridges.sharingBlocked();
      let during: string | null = null;
      const stop = intercept(async (method, path) => {
        if (during !== null || method !== "GET" || !path.endsWith("/bridges")) return null;
        during = "asked";
        stop();
        during = await save(t, note, seen, "during").then(
          () => "landed",
          (err: Error) => err.message,
        );
        return null;
      });
      await t.bridges.resecure([keep.bridge_id]);
      expect(during).toMatch(/Re-secure sharing/);
    });

    it("its document writes stop when a pass moves nothing", async () => {
      const t = await page();
      await t.folders.settings.set("work", "shared");
      await t.folders.settings.set("w2", "shared");
      const old = held("shared_rules");
      await t.folders.settings.set("w3", "shared");
      await t.folders.settings.set("w4", "shared");
      const b = await approve(t, 0xb7, "breq_1");
      await t.notes.createNote({ body: "s", path: "work/a" });
      await t.bridges.sharingBlocked();
      serve("shared_rules", old);
      expect(await t.bridges.sharingBlocked()).toBe("older_key");
      const otherTab = await page();
      let batches = 0;
      let click: Promise<unknown> | null = null;
      intercept((method, path, body) => {
        if (!isBatch(method, path)) return null;
        batches += 1;
        if (!isRotation(method, path, body)) {
          click ??= otherTab.bridges.revoke(b.bridge_id).catch(() => undefined);
        }
        return null;
      });
      await t.bridges.resecure([b.bridge_id]).catch(() => undefined);
      await click;
      expect(batches).toBeLessThan(50);
    }, 60000);
  });

  describe("old documents, from before the version was bound", () => {
    const rules = [{ folder_path: "work", access: "shared", kind: "folder" }] as const;

    /** The server holds the old documents, and a page opens on a device that has a
     *  record with a bound copy, or on one that has none. */
    async function oldVault(recorded: boolean) {
      const first = await page();
      if (recorded) {
        await first.folders.dirs.create("work");
        await first.folders.settings.set("work", "shared");
      }
      first.lock();
      const key = await contentKey();
      const seal = (name: DocName, plain: Uint8Array, version: number, under = key) =>
        serve(name, {
          payload: encryptEnvelope(plain, under, adForVaultDocUnbound(name)),
          version,
        });
      seal("folders", encodeFolders([{ folder_path: "work", deleted_at: null }]), 4);
      seal("access_rules", encodeRules(rules), 7);
      seal("shared_rules", encodeRules(rules), 7, sharedKeyFor(key, 1));
      const before = JSON.stringify([...server.docs]);
      server.calls.length = 0;
      return { t: recorded ? await page() : await otherDevice(), before };
    }
    const devices = [
      { what: "a device with no record", recorded: false },
      { what: "one whose record has a bound copy", recorded: true },
    ];

    it.each(devices)("on $what are refused, and nothing is written over them", async ({
      recorded,
    }) => {
      const { t, before } = await oldVault(recorded);
      await expect(t.folders.settings.list()).rejects.toThrow();
      await expect(t.folders.dirs.list()).rejects.toThrow();
      // Notes are not documents: they still list.
      await t.notes.list();
      await wait(20);
      expect(JSON.stringify([...server.docs])).toBe(before);
      expect(server.calls.filter((c) => isBatch(c.method, c.path))).toEqual([]);
    });

    it.each(devices)("on $what, Re-secure sharing seals what its record holds", async ({
      recorded,
    }) => {
      const { t } = await oldVault(recorded);
      await t.bridges.resecure([]);
      if (recorded) {
        const { payload, version } = held("access_rules");
        const ad = adForVaultDoc("access_rules", version);
        expect(opened(payload, await contentKey(), ad)).toContain('"work"');
      }
      expect(await t.folders.settings.list()).toEqual(recorded ? rules : []);
      expect(await folderNames(t)).toEqual(recorded ? ["work"] : []);
    });
  });

  const recordName = async () => deviceRecordName(await contentKey(), SECRET.accountId);
  const recordAd = () => adForLocalPrefs(`device-record\0${SECRET.accountId}`);
  /** The record as stored. */
  async function storedText() {
    const raw = store.data.get(await recordName());
    if (raw === undefined) throw new Error("no record");
    return opened(raw, await contentKey(), recordAd());
  }
  const stored = async () => decodeRecord(await storedText());
  /** Rewrites it as a tab on the build before wrote it: the same, with no epoch. */
  async function stripEpoch() {
    const name = await recordName();
    const plain = bytes(encodeRecord(await stored()));
    store.data.set(name, encryptEnvelope(plain, await contentKey(), recordAd()));
    return name;
  }
  /** A record with a Disconnect, a floor and a note in it, which a Forget must lose. */
  async function everythingToForget(t: Transport) {
    await t.folders.settings.set("work", "shared");
    const c = await approve(t, 0x11, "breq_c");
    await t.notes.createNote({ body: "x", path: "own/x" });
    await t.notes.list();
    await t.bridges.revoke(c.bridge_id);
    expect(await stored()).toMatchObject({ floor: 2, revoked: { size: 1 } });
  }

  describe("forgetting this device", () => {
    it.each([
      { tab: "open throughout", locked: false, newRecord: false },
      { tab: "open throughout", locked: false, newRecord: true },
      { tab: "locked at the time", locked: true, newRecord: true },
    ])("a tab $tab locks and does not put it back (a new record first: $newRecord)", async ({
      locked,
      newRecord,
    }) => {
      const a = await page();
      const b = await page();
      await everythingToForget(a);
      await b.folders.settings.list();
      await b.notes.list();
      if (locked) b.lock();
      await a.forgetDevice();
      // Told at once: no read, no write and no click in b.
      await vi.waitFor(() => expect(b.isUnlocked()).toBe(false));
      expect(store.data.size).toBe(0);
      if (newRecord) {
        const c = await page();
        await c.notes.list();
        expect((await stored()).revoked.size).toBe(0);
        c.lock();
      }
      await b.folders.settings.list().catch(() => undefined);
      expect(b.isUnlocked()).toBe(false);
      await b.unlock(SECRET);
      await b.notes.list();
      expect(b.isUnlocked()).toBe(true);
      expect((await stored()).revoked.size).toBe(0);
    });

    it.each([
      1, 2,
    ])("what a write has in hand when the person forgets does not land after it: %i tab(s)", async (tabs) => {
      const a = await page();
      const b = tabs === 1 ? a : await page();
      const { released, release } = latch();
      const set = store.set;
      let holding = false;
      store.set = async (k, v) => {
        holding = true;
        await released;
        return set(k, v);
      };
      const writing = b.folders.settings.set("work", "shared").catch(() => undefined);
      await vi.waitFor(() => expect(holding).toBe(true));
      const forgetting = a.forgetDevice();
      await wait(20);
      release();
      await forgetting;
      store.set = set;
      await writing;
      expect(store.data.size).toBe(0);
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
      const { released, release } = latch();
      let holding = false;
      intercept(async (method, path, _body, send) => {
        if (holding || method !== "DELETE" || !path.includes(desk.bridge_id)) return null;
        holding = true;
        const res = await send();
        await released;
        return res;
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
          await wait(30);
        }
        return get(k);
      };
      await b.unlock(SECRET);
      await wait(200);
      store.get = get;
      await going;
      expect((await stored()).revoked.size).toBe(0);
    });

    it.each([
      { how: "told by another tab", told: true },
      { how: "finding it evicted at a read", told: false },
    ])("a tab with a listener, $how, saves what is open first and writes nothing to the record", async ({
      told,
    }) => {
      const a = await page();
      const b = await page();
      await everythingToForget(a);
      await b.folders.settings.list();
      const note = await b.notes.createNote({ body: "typing", path: "own/y" });
      const seen = await b.notes.readBody(note.note_id);
      const lockLikeTheRail = vi.fn();
      b.onForgottenElsewhere(lockLikeTheRail);
      if (told) {
        await a.forgetDevice();
        await vi.waitFor(() => expect(lockLikeTheRail).toHaveBeenCalledTimes(1));
      } else {
        store.data.clear();
        await b.folders.settings.list().catch(() => undefined);
        expect(lockLikeTheRail).toHaveBeenCalledTimes(1);
      }
      // Still open for the flush, which lands, and nothing goes back into the store.
      expect(b.isUnlocked()).toBe(true);
      await save(b, note, { ...seen, opCount: seen.opCount + 1 }, "typing, saved");
      expect(b.isUnlocked()).toBe(true);
      expect(store.data.size).toBe(0);
      // Locked at once when told, with what the save left to write still waiting.
      if (!told) {
        await b.folders.settings.list().catch(() => undefined);
        expect(lockLikeTheRail).toHaveBeenCalledTimes(1);
        expect(store.data.size).toBe(0);
      }
      b.lock();
      // The lock forgot its copy: the next unlock starts a new record, not the old one.
      await b.unlock(SECRET);
      expect((await read(b, note)).body).toBe("typing, saved");
      await b.notes.list();
      expect(b.isUnlocked()).toBe(true);
      expect((await stored()).revoked.size).toBe(0);
    });

    /** Says on the channel Forget uses what this browser's other tabs hear. */
    async function tellTabs(message: unknown) {
      const channel = new BroadcastChannel("superstow-device-record");
      channel.postMessage(message);
      channel.close();
      await wait(50);
    }

    it("heard with nothing to save first, as mid-unlock, it forgets its copy at once", async () => {
      const t = await page();
      await t.notes.createNote({ body: "x", path: "own/x" });
      const key = await contentKey();
      const message = { forgotten: await recordName(), epoch: recordEpoch(await storedText()) };
      for (const flushes of [false, true]) {
        const onRecordGone = vi.fn();
        const vault = createSealedVault({
          api: createApiClient(),
          getKey: () => key,
          getAccountId: () => SECRET.accountId,
          deviceBackend: store,
          onRecordGone,
          onForgottenElsewhere: () => flushes,
        });
        await vault.openRecord();
        await tellTabs(message);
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
      const mine = await recordName();
      const epoch = recordEpoch(await storedText());
      const notItsOwn = [
        await deviceRecordName(await contentKey(), "ACRN-OTHER-0002"),
        await deviceRecordName(new Uint8Array(32), SECRET.accountId),
      ];
      for (const forgotten of notItsOwn) await tellTabs({ forgotten, epoch: null });
      await tellTabs({ forgotten: mine, epoch: "an-epoch-this-tab-is-not-on" });
      await tellTabs({ forgotten: 7, epoch: null });
      await tellTabs("forget");
      expect(heard).not.toHaveBeenCalled();
      expect(b.isUnlocked()).toBe(true);
      // The real one does, so the cases above were heard and turned down.
      await tellTabs({ forgotten: mine, epoch });
      expect(heard).toHaveBeenCalledTimes(1);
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

  describe("a record with no epoch, from a tab on the build before", () => {
    it("locks nothing, and two tabs on it agree on one, so a write by either locks neither", async () => {
      const a = await page();
      await a.notes.createNote({ body: "x", path: "own/x" });
      await stripEpoch();
      await a.folders.settings.list();
      expect(a.isUnlocked()).toBe(true);
      const b = await page();
      await b.folders.settings.list();
      await b.folders.settings.set("work", "shared");
      expect(b.isUnlocked()).toBe(true);
      await a.folders.settings.list();
      expect(a.isUnlocked()).toBe(true);
    });

    it.each([
      "a tab already open",
      "a tab that unlocks on it",
    ])("whose stamp fails still lets sharing run in %s, and is not tried again while it is unchanged", async (which) => {
      const a = await page();
      await a.notes.createNote({ body: "x", path: "own/x" });
      await stripEpoch();
      const realSet = store.set;
      let asked = 0;
      store.set = (k, v) => {
        asked += 1;
        // A store that stays broken for the one unlocking, and recovers for the other.
        const recovered = asked > 1 && which === "a tab already open";
        return recovered ? realSet(k, v) : Promise.reject(new Error("quota"));
      };
      if (which === "a tab that unlocks on it") a.lock();
      const t = which === "a tab already open" ? a : await page();
      if (t === a) await t.folders.settings.list();
      expect(asked).toBe(1);
      await expect(t.bridges.sharingBlocked()).resolves.toBeNull();
      await t.folders.settings.list();
      await t.notes.list();
      expect(asked).toBe(1);
      await expect(t.bridges.sharingBlocked()).resolves.toBeNull();
    });

    it("whose stamp hangs still lets sharing run", async () => {
      const a = await page();
      await a.notes.createNote({ body: "x", path: "own/x" });
      a.lock();
      await stripEpoch();
      let asked = 0;
      store.set = () => {
        asked += 1;
        return new Promise(() => undefined);
      };
      fakeClock();
      let b: Transport | undefined;
      void page().then((t) => {
        b = t;
      });
      await runClock(
        () => asked > 0,
        () => b !== undefined,
      );
      expect(asked).toBe(1);
      await expect((b as unknown as Transport).bridges.sharingBlocked()).resolves.toBeNull();
    });

    it("a Disconnect in the quiet after a hung stamp refuses sharing until it is written", async () => {
      const a = await page();
      await a.folders.settings.set("work", "shared");
      const gone = await approve(a, 0x21, "breq_gone");
      await stripEpoch();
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
      fakeClock();
      let done = false;
      void a.folders.settings.list().finally(() => {
        done = true;
      });
      await runClock(
        () => asked > 0,
        () => done,
      );
      await expect(a.bridges.sharingBlocked()).resolves.toBeNull();
      // In the quiet that follows, the Disconnect cannot reach the store.
      const said = await a.bridges.revoke(gone.bridge_id).then(
        () => "",
        (e: Error) => e.message,
      );
      // The record is waiting, not broken, and a reload may lose the mark.
      expect(said).toContain("still saving its sharing record");
      expect(said).toContain("reloading before it saves may lose");
      expect(said).not.toContain("then reload");
      // Settings says the same, not that storage is broken.
      await expect(a.bridges.sharingBlocked()).resolves.toBe("record_waiting");
      // The store answers again, and once the quiet is over the next read writes it.
      await answer();
      vi.setSystemTime(Date.now() + 31_000);
      await a.folders.settings.list();
      await expect(a.bridges.sharingBlocked()).resolves.toBeNull();
      vi.useRealTimers();
      // And a reload keeps it.
      expect((await stored()).revoked.has(gone.bridge_id)).toBe(true);
      const b = await page();
      await expect(b.bridges.sharingBlocked()).resolves.toBeNull();
    });

    it("after a stamp that failed, a record forgotten elsewhere still locks this tab", async () => {
      const a = await page();
      await everythingToForget(a);
      a.lock();
      const name = await stripEpoch();
      const realSet = store.set;
      store.set = () => Promise.reject(new Error("transient"));
      // Its first read is of a record with no epoch, and the stamp fails.
      const b = await page();
      await b.folders.settings.list();
      store.set = realSet;
      // Forgotten by a tab whose message this one never heard.
      store.data.delete(name);
      await b.folders.settings.list().catch(() => undefined);
      expect(b.isUnlocked()).toBe(false);
      expect(store.data.has(name)).toBe(false);
    });
  });

  describe("a bridge kept on an old key", () => {
    /** What a bridge files for review: sealed under shared key `version`, under an id
     *  of its own. */
    async function file(
      id: string,
      version: number,
      pairing: string,
      over: Record<string, unknown> = {},
    ) {
      const key = await sharedKey(version);
      const row = {
        ...proposal(id, null),
        pairing_id: pairing,
        seal_key: version,
        body_ciphertext: encryptEnvelope(bytes("from the agent"), key, adForProposal(id, pairing)),
        meta: encryptEnvelope(
          bytes(JSON.stringify({ path: "work/from-agent" })),
          key,
          adForProposalMeta(id),
        ),
        ...over,
      };
      server.waiting.push(row);
      return row;
    }

    /** A note a bridge files without review: sealed under shared key `version`. */
    async function fileNote(id: string, version: number, pairing: string) {
      server.notes.set(id, {
        note_id: id,
        meta: encryptEnvelope(
          bytes(
            JSON.stringify({ v: 1, path: "work/from-agent", frontmatter: {}, structure: null }),
          ),
          await sharedKey(version),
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

    const accept = (t: Transport, p: Proposal) =>
      t.proposals.accept({
        proposal: p,
        badge: "new" as const,
        pairingLabel: "x",
        body: "from the agent",
      });
    /** The one proposal waiting, as the page lists it. */
    async function listedOne(t: Transport) {
      const listed = await t.proposals.list("pending");
      expect(listed).toHaveLength(1);
      return listed[0] as NonNullable<(typeof listed)[number]>;
    }

    /** Two bridges connected, on shared key 1. */
    async function twoBridges() {
      const t = await page();
      await t.folders.dirs.create("work");
      await t.folders.settings.set("work", "shared");
      const stays = (await approve(t, 1, "desk")).bridge_id;
      const gone = (await approve(t, 2, "laptop")).bridge_id;
      return { t, stays, gone };
    }

    /** One is disconnected, so the key moves. The server hides that from the one that
     *  stayed, and takes what it files under the key the disconnected one still holds. */
    async function keptBehind() {
      const bridges = await twoBridges();
      await bridges.t.bridges.revoke(bridges.gone);
      expect(server.sharedKeyVersion()).toBe(2);
      return bridges;
    }

    it.each([
      "a new note",
      "an edit",
    ])("a proposal for %s is refused, says which bridge, and nothing is sealed under the old key", async (kind) => {
      const { t, stays, gone } = await twoBridges();
      const note = await t.notes.createNote({ body: "text", path: "work/a" });
      await t.bridges.revoke(gone);
      expect(server.sharedKeyVersion()).toBe(2);
      const target = kind === "an edit" ? { target_note_id: note.note_id } : {};
      await file("prop_behind", 1, stays, target);
      const head = rowOf(note).snapshot.snapshot_id;
      server.calls.length = 0;

      const listed = await listedOne(t);
      expect(listed.kept_behind).toBe(true);
      if (kind === "a new note") {
        expect(await t.proposals.readBody(listed)).toEqual({ body: "from the agent" });
      }
      await expect(accept(t, listed)).rejects.toThrow(
        /desk is behind: .*older shared key.*server may be hiding a key change.*Disconnect it, then approve it again/,
      );
      expect(accepts()).toEqual([]);
      expect(sharedSeals()).toEqual([]);
      expect(changesSent()).toEqual([]);
      expect(rowOf(note).snapshot.snapshot_id).toBe(head);

      // And in a page that did not rotate.
      t.lock();
      expect((await listedOne(await page())).kept_behind).toBe(true);
    });

    it.each([
      { queue: "read honestly", lies: false },
      { queue: "naming the current key for that read", lies: true },
    ])("Disconnecting that bridge, with the queue $queue, does not vouch for the proposal", async ({
      lies,
    }) => {
      const { t, stays } = await keptBehind();
      await file("prop_behind", 1, stays);
      const honest = intercept((method, path) => {
        if (!lies || method !== "GET" || !path.endsWith("/account/proposals")) return null;
        const seal_key = server.sharedKeyVersion();
        return json(
          200,
          server.waiting.map((p) => ({ ...p, seal_key })),
        );
      });
      await t.bridges.revoke(stays);
      honest();
      expect(server.sharedKeyVersion()).toBe(3);
      const listed = await listedOne(t);
      expect(listed.kept_behind).toBe(true);
      await expect(accept(t, listed)).rejects.toThrow(/is behind/);
      expect(accepts()).toEqual([]);
      expect((await listedOne(await otherDevice())).kept_behind).toBe(true);
    });

    it.each([
      { when: "when the key moves", later: false },
      { when: "through later rotations and pin writes", later: true },
    ])("an honest proposal waiting $when is not refused, on any device", async ({ later }) => {
      const { t, stays, gone } = await twoBridges();
      await file("prop_honest", 1, stays);
      await t.bridges.revoke(gone);
      expect(server.sharedKeyVersion()).toBe(2);
      if (later) {
        await approve(t, 3, "third");
        const another = await approve(t, 4, "fourth");
        await t.bridges.revoke(another.bridge_id);
        expect(server.sharedKeyVersion()).toBe(3);
      }
      const listed = await listedOne(t);
      expect(listed.kept_behind).toBeUndefined();
      await expect(accept(t, listed)).resolves.toBeTruthy();
      expect(accepts()).toHaveLength(1);
      // Another device, with no record, reads the list from the sealed document.
      expect((await listedOne(await otherDevice())).kept_behind).toBeUndefined();
    });

    it("a proposal filed while the rotation is being prepared cannot be missed", async () => {
      const { t, stays, gone } = await twoBridges();
      let filed = false;
      // After the browser read the queue, and before its batch: an honest server
      // takes it, since the key has not moved yet.
      intercept(async (method, path, body) => {
        if (filed || !isRotation(method, path, body)) return null;
        filed = true;
        await file("prop_race", 1, stays);
        return null;
      });
      await t.bridges.revoke(gone);
      expect(server.sharedKeyVersion()).toBe(2);
      const listed = await listedOne(t);
      expect(listed.proposal_id).toBe("prop_race");
      expect(listed.kept_behind).toBeUndefined();
    });

    it("a proposal under the current key is not refused, whatever the server says of it", async () => {
      const { t, stays } = await keptBehind();
      await file("prop_now", 2, stays, { kept_behind: true });
      const listed = await listedOne(t);
      expect(listed.kept_behind).toBeUndefined();
      await expect(accept(t, listed)).resolves.toBeTruthy();
    });

    it("a row that does not open under its key offers no Disconnect", async () => {
      const { t, stays } = await keptBehind();
      await file("prop_forged", 1, stays, { body_ciphertext: "junk" });
      expect((await listedOne(t)).kept_behind).toBeUndefined();
    });

    it("a row whose id is not a string does not reach the sealed list", async () => {
      const { t, stays, gone } = await twoBridges();
      const row = await file("prop_x", 1, stays);
      server.waiting.pop();
      intercept((method, path) =>
        method === "GET" && path.endsWith("/account/proposals")
          ? json(200, [{ ...row, proposal_id: 5 }])
          : null,
      );
      await t.bridges.revoke(gone);
      const again = await page();
      await expect(again.notes.createNote({ body: "mine", path: "own/x" })).resolves.toBeTruthy();
    });

    it("a read that crosses another device's rotation calls nothing behind, and the accept lands next", async () => {
      const { t, stays, gone } = await twoBridges();
      await t.notes.createNote({ body: "shared text", path: "work/a" });
      await t.notes.list();
      await file("prop_edit", 1, stays);
      const listed = await listedOne(t);
      expect(listed.kept_behind).toBeUndefined();
      const staleDocs = [...server.docs].map(([name, d]) => ({ name, ...d }));
      const other = await otherDevice();
      await other.notes.list();
      await other.bridges.revoke(gone);
      expect(server.sharedKeyVersion()).toBe(2);
      // A listing from after the rotation raises this page's floor. Its documents and
      // its number are then from before.
      await t.notes.list();
      const settle = intercept(async (method, path, _body, send) => {
        if (method !== "GET") return null;
        if (path.endsWith("/vault-docs")) return json(200, staleDocs);
        if (!path.endsWith("/account")) return null;
        return json(200, { ...((await (await send()).json()) as object), shared_key_version: 1 });
      });
      const refused = await accept(t, listed).catch((e: Error) => e.message);
      expect(refused).toMatch(/older shared key or sharing settings/);
      expect(refused).not.toMatch(/is behind/);
      expect((await listedOne(t)).kept_behind).toBeUndefined();
      settle();
      const again = await listedOne(t);
      expect(again.kept_behind).toBeUndefined();
      await expect(accept(t, again)).resolves.toBeTruthy();
    });

    it("an old row of one settled elsewhere says so, and does not blame the bridge", async () => {
      const { t, stays, gone } = await twoBridges();
      await file("prop_settled", 1, stays);
      const listed = await listedOne(t);
      // Another device discards it, and then the key moves.
      server.waiting.length = 0;
      await t.bridges.revoke(gone);
      const refused = await accept(t, listed).catch((e: Error) => e.message);
      expect(refused).toMatch(/already settled/);
      expect(refused).not.toMatch(/is behind/);
      expect(accepts()).toEqual([]);
    });

    it("a list that crosses one settled and a rotation does not call it behind", async () => {
      const { t, stays, gone } = await twoBridges();
      await file("prop_settled", 1, stays);
      const other = await otherDevice();
      await other.notes.list();
      let armed = true;
      intercept(async (method, path) => {
        if (!armed || method !== "GET" || !path.endsWith("/account/proposals")) return null;
        armed = false;
        const rows = [...server.waiting];
        server.waiting.length = 0;
        await other.bridges.revoke(gone);
        return json(200, rows);
      });
      const listed = await t.proposals.list("pending");
      expect(listed.filter((p) => p.kept_behind)).toEqual([]);
      expect(armed).toBe(false);
    });

    describe("a key change left owed", () => {
      /** The Disconnect of `id` lands with no key change after it, as from a tab that
       *  closed, and this page was not told. */
      function goneElsewhere(id: string) {
        const row = serverBridge(id);
        if (!row) throw new Error("no such bridge");
        row.revoked_at = "2026-11-04T00:00:00Z";
      }
      const owedElsewhere = async () => {
        const bridges = await twoBridges();
        const note = await bridges.t.notes.createNote({ body: "text", path: "work/a" });
        goneElsewhere(bridges.gone);
        return { ...bridges, note };
      };

      it("finishes with nobody saving a note, once across tabs, wrapped for the bridge that stays", async () => {
        const { t, stays, gone, note } = await owedElsewhere();
        const tabs = [t, await page()];
        expect(await Promise.all(tabs.map((tab) => tab.bridges.keyChangeOwed()))).toEqual([
          true,
          true,
        ]);
        await Promise.all(tabs.map((tab) => tab.bridges.finishKeyChange()));
        expect(server.sharedKeyVersion()).toBe(2);
        expect(wrapsFor(stays)).toEqual([2]);
        expect(wrapsFor(gone)).toEqual([]);
        expect(rowOf(note).snapshot.seal_key).toBe(2);
        expect(await t.bridges.keyChangeOwed()).toBe(false);
      });

      it("sends nothing from a locked page", async () => {
        const { t } = await owedElsewhere();
        t.lock();
        server.calls.length = 0;
        await expect(t.bridges.keyChangeOwed()).rejects.toThrow();
        await expect(t.bridges.finishKeyChange()).rejects.toThrow();
        expect(server.calls).toEqual([]);
      });

      /** What only the person can settle. `check`: the one they can accept, for the key
       *  change to finish. */
      it.each<{
        what: string;
        check?: KeyChangeCheck;
        says: RegExp;
        arrange: () => Promise<Transport>;
      }>([
        {
          what: "a browser where they have not confirmed the bridges",
          check: "new_device",
          says: /not confirmed your bridges/,
          arrange: async () => {
            await owedElsewhere();
            // However often it is unlocked there, and reads the list.
            const theirs = createMemoryStore();
            const first = await page(theirs);
            await first.notes.list();
            first.lock();
            return page(theirs);
          },
        },
        {
          what: "a note filed under an older key",
          check: "filed_behind",
          says: /review queue/,
          arrange: async () => {
            const { t, stays } = await keptBehind();
            const third = await approve(t, 3, "third");
            await fileNote("note_filed", 1, stays);
            goneElsewhere(third.bridge_id);
            return t;
          },
        },
        {
          what: "a server behind this device",
          says: /Re-secure sharing/,
          arrange: async () => {
            const { t } = await owedElsewhere();
            const restore = backup();
            await t.bridges.finishKeyChange();
            restore();
            return t;
          },
        },
        {
          what: "a bridge nobody here approved",
          says: /did not approve/,
          arrange: async () => {
            const { t, stays } = await owedElsewhere();
            const row = serverBridge(stays);
            server.bridges.push({ ...(row as NonNullable<typeof row>), bridge_id: "pair_new" });
            return t;
          },
        },
        {
          what: "a Disconnect that did not land",
          says: /Disconnect it again/,
          arrange: async () => {
            const { t, gone } = await twoBridges();
            const settle = intercept((method) =>
              method === "DELETE" ? json(500, { code: "internal", message: "down" }) : null,
            );
            await expect(t.bridges.revoke(gone)).rejects.toThrow();
            settle();
            return t;
          },
        },
        {
          what: "a shared note that will not open",
          says: /could not be opened/,
          arrange: async () => {
            const { t, note } = await owedElsewhere();
            rowOf(note).snapshot.payload = "junk";
            return t;
          },
        },
      ])("is left for the person: $what", async ({ check, says, arrange }) => {
        const t = await arrange();
        const before = server.sharedKeyVersion();
        server.calls.length = 0;
        expect(await t.bridges.keyChangeOwed()).toBe(true);
        // Accepting any other check does not pass this one.
        const others = (["new_device", "filed_behind"] as const).filter((c) => c !== check);
        const refused = await t.bridges.finishKeyChange({ accepts: others }).catch((e) => e);
        expect(refused).toMatchObject({ message: expect.stringMatching(says) });
        expect(apiDetail(refused, "check")).toBe(check);
        expect(changesSent()).toEqual([]);
        if (!check) return;

        await t.bridges.finishKeyChange({ accepts: [check] });
        expect(server.sharedKeyVersion()).toBe(before + 1);
      });
    });

    describe("what lands without review", () => {
      const FILED = { note_id: "note_filed" };
      const keptOnOldKey = { seal_key: 1, level_confirmed: false };

      it("a note filed under the old key is flagged and starts no write, and Keep is refused", async () => {
        const { t, stays } = await keptBehind();
        await fileNote(FILED.note_id, 1, stays);
        expect(await listedNote(t, FILED.note_id)).toMatchObject({
          kept_behind: true,
          landed_outside_trusted: true,
        });
        server.calls.length = 0;
        await t.notes.list();
        // The listing settles access after it answers, so give that time to start.
        await wait(30);
        // One read of the documents, the listing's own: a write would read them again.
        expect(server.calls.filter((c) => c.path === "/vault-docs")).toHaveLength(1);
        expect(changesSent()).toEqual([]);

        await expect(t.notes.keep(FILED.note_id)).rejects.toThrow(
          /is behind: this note is sealed under an older shared key.*Disconnect that bridge, and connect it again only if you still use it\. Nothing was kept\./,
        );
        await t.notes.list();
        expect(rowOf(FILED)).toMatchObject(keptOnOldKey);
        expect(sharedSeals()).toEqual([]);

        await t.notes.delete(FILED.note_id);
        expect(rowOf(FILED).deleted_at).not.toBeNull();
      });

      // As SECURITY.md says: a rotation moves it, and the warning goes with it.
      it.each([
        { folder: "shared", after: "waits for Keep", outside: true },
        { folder: "trusted", after: "lands with no card", outside: undefined },
      ] as const)("in a $folder folder it stays on the old key and flagged, until a rotation moves it and it $after", async ({
        folder,
        outside,
      }) => {
        const { t, stays, gone } = await twoBridges();
        await t.folders.settings.set("work", folder);
        await t.bridges.revoke(gone);
        await fileNote(FILED.note_id, 1, stays);
        const isFlagged = async () => {
          expect(await listedNote(t, FILED.note_id)).toMatchObject({ kept_behind: true });
          expect(rowOf(FILED)).toMatchObject(keptOnOldKey);
        };
        await isFlagged();
        await t.folders.settings.list();
        await isFlagged();
        // Nothing unrelated moves or confirms it either.
        await t.folders.settings.set("other", "private");
        await t.notes.createNote({ body: "shared", path: "work/b" });
        await isFlagged();

        await t.bridges.revoke(stays);

        expect(rowOf(FILED).seal_key).toBe(3);
        const listed = await listedNote(t, FILED.note_id);
        expect(listed?.kept_behind).toBeUndefined();
        expect(listed?.landed_outside_trusted).toBe(outside);
      });

      it("one filed honestly before the key moved is not flagged, and Keep lands", async () => {
        const { t, stays, gone } = await twoBridges();
        await fileNote(FILED.note_id, 1, stays);
        await t.bridges.revoke(gone);
        expect(rowOf(FILED).seal_key).toBe(2);
        expect((await listedNote(t, FILED.note_id))?.kept_behind).toBeUndefined();
        await t.notes.keep(FILED.note_id);
        expect(rowOf(FILED).level_confirmed).toBe(true);
      });

      it("an auto-accepted proposal under the old key shows in History unflagged", async () => {
        const { t, stays } = await keptBehind();
        const row = await file("prop_auto", 1, stays);
        server.waiting.pop();
        server.resolved.push({ ...row, status: "accepted", auto_accepted: true });
        const [listed] = await t.proposals.list("resolved");
        expect(listed?.proposal_id).toBe("prop_auto");
        expect(listed?.kept_behind).toBeUndefined();
      });
    });
  });

  // The editor shows a refusal's message only when this app wrote it: a server can
  // send any text, and it must not read as the app's own.
  describe("words for the person", () => {
    it("a save the server refuses keeps the server's words unmarked", async () => {
      const t = await page();
      const note = await t.notes.createNote({ body: "x", path: "own/a" });
      const seen = await read(t, note);
      intercept((method, path) =>
        method === "PATCH" && path.endsWith(`/notes/${note.note_id}`)
          ? json(400, { code: "invalid_input", message: "snapshot.payload is required" })
          : null,
      );
      await expect(save(t, note, seen)).rejects.toMatchObject({
        code: "invalid_input",
        forPerson: false,
      });
    });

    it("a save that pays the rotation, refused inside it, keeps the app's words marked", async () => {
      const { t, note } = await sharedNote();
      const restore = backup();
      const gone = await approve(t, 0x51, "breq_gone");
      const allowRotations = refuseRotations();
      await expect(t.bridges.revoke(gone.bridge_id)).rejects.toThrow();
      allowRotations();
      const seen = await read(t, note);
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

      await expect(save(t, note, seen)).rejects.toMatchObject(forPerson(/older shared key/));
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
