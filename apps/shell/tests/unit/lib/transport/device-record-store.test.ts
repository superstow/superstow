/**
 * The device record itself: the merge, its sealed form, and plain IndexedDB, on
 * fake-indexeddb because jsdom has none.
 */

import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApiClient } from "@/lib/api/client";
import type { KdfParams } from "@/lib/api/types";
import { clientIdStore } from "@/lib/client-id";
import { createTestSessionStore } from "@/lib/session/store";
import {
  createIdbBackend,
  type DeviceRecord,
  decodeRecord,
  EMPTY_RECORD,
  encodeRecord,
  mergeRecords,
  RECORD_DEADLINE_MS,
  withRecordLock,
} from "@/lib/transport/device-record";
import { createHttpTransport } from "@/lib/transport/http";
import { createSealGate } from "@/lib/transport/seal-gate";
import { createSealedVault } from "@/lib/transport/sealed-vault";
import { installFakeServer } from "./fake-server";

const rec = (over: Partial<DeviceRecord>): DeviceRecord => ({ ...EMPTY_RECORD, ...over });
const marks = {
  clicked: 0,
  asked: 0,
  landed: 0,
  refused: false,
  taken: false,
};

const SAMPLES: ReadonlyArray<DeviceRecord> = [
  EMPTY_RECORD,
  rec({ floor: 3, owedAt: 2, rotatedTo: 3, docs: new Map([["bridges", 4]]) }),
  rec({
    floor: 2,
    owedAt: 2,
    docs: new Map([
      ["bridges", 9],
      ["folders", 1],
    ]),
  }),
  rec({ revoked: new Map([["a", { ...marks, clicked: 1, asked: 1 }]]) }),
  rec({ revoked: new Map([["a", { ...marks, clicked: 1, asked: 1, landed: 1 }]]) }),
  rec({
    revoked: new Map([
      ["a", { ...marks, refused: true }],
      ["b", { ...marks, taken: true }],
    ]),
  }),
  rec({ sameKey: new Map([["a", new Set(["b"])]]) }),
  rec({ sameKey: new Map([["a", new Set(["c"])]]) }),
  rec({ quarantine: new Map([["n", { held: 1, freed: 0 }]]) }),
  rec({ quarantine: new Map([["n", { held: 1, freed: 1 }]]) }),
  rec({ quarantine: new Map([["n", { held: 2, freed: 1 }]]) }),
  rec({ notes: new Map([["n", { up: 0, down: 0, key: 0, path: "p" }]]) }),
  rec({ notes: new Map([["n", { up: 0, down: 0, key: 0, path: "q" }]]) }),
  rec({ notes: new Map([["n", { up: 1, down: 0, key: 2, path: "p" }]]) }),
  rec({ notes: new Map([["n", { up: 1, down: 1, key: 0, path: "r" }]]) }),
  rec({ pins: { at: 2, value: [{ bridge_id: "a", key: "k", auth: "s" }] } }),
  rec({ pins: { at: 2, value: [{ bridge_id: "b", key: "k", auth: "s" }] } }),
  rec({ rules: { at: 5, value: [{ folder_path: "w", kind: "folder", access: "shared" }] } }),
];

const same = (a: DeviceRecord, b: DeviceRecord) => expect(encodeRecord(a)).toBe(encodeRecord(b));

describe("merging two copies of the record", () => {
  it("in any order, any number of times, gives one answer", () => {
    for (const a of SAMPLES) {
      same(mergeRecords(a, a), a);
      for (const b of SAMPLES) {
        same(mergeRecords(a, b), mergeRecords(b, a));
        for (const c of SAMPLES) {
          same(mergeRecords(mergeRecords(a, b), c), mergeRecords(a, mergeRecords(b, c)));
        }
      }
    }
  });

  it("takes the higher floor and every mark", () => {
    const m = mergeRecords(
      rec({ floor: 3, docs: new Map([["bridges", 2]]) }),
      rec({
        floor: 2,
        docs: new Map([
          ["bridges", 9],
          ["folders", 1],
        ]),
      }),
    );
    expect(m.floor).toBe(3);
    expect(m.docs.get("bridges")).toBe(9);
    expect(m.docs.get("folders")).toBe(1);
  });

  it("owed wins over a copy that has not heard, and ends by a rotation past it", () => {
    const owed = rec({ owedAt: 2, floor: 2 });
    const stale = rec({ floor: 2 });
    expect(mergeRecords(owed, stale).owedAt).toBe(2);
    const paid = mergeRecords(owed, rec({ floor: 3, rotatedTo: 3 }));
    expect(paid.rotatedTo > paid.owedAt).toBe(true);
  });

  it("a revoke wins over a copy that has not heard, and a landing ends that click only", () => {
    const clicked = rec({ revoked: new Map([["a", { ...marks, clicked: 1, asked: 1 }]]) });
    expect(mergeRecords(clicked, EMPTY_RECORD).revoked.get("a")?.asked).toBe(1);
    const landed = rec({
      revoked: new Map([["a", { ...marks, clicked: 1, asked: 1, landed: 1 }]]),
    });
    expect(mergeRecords(clicked, landed).revoked.get("a")).toMatchObject({ asked: 1, landed: 1 });
    // Another click, which that landing did not see.
    const again = rec({ revoked: new Map([["a", { ...marks, clicked: 2, asked: 2 }]]) });
    const m = mergeRecords(landed, again).revoked.get("a");
    expect((m?.asked ?? 0) > (m?.landed ?? 0)).toBe(true);
  });

  it("a quarantine wins over a release that did not see it", () => {
    const released = rec({ quarantine: new Map([["n", { held: 1, freed: 1 }]]) });
    const heldAgain = rec({ quarantine: new Map([["n", { held: 2, freed: 1 }]]) });
    const m = mergeRecords(released, heldAgain).quarantine.get("n");
    expect((m?.held ?? 0) > (m?.freed ?? 0)).toBe(true);
    const fresh = rec({ quarantine: new Map([["n", { held: 1, freed: 0 }]]) });
    expect(mergeRecords(fresh, EMPTY_RECORD).quarantine.get("n")?.held).toBe(1);
  });

  it("is never decided by which copy is newer: a stale copy cannot undo a landing", () => {
    const newer = rec({ floor: 5, revoked: new Map([["a", { ...marks, asked: 1, landed: 1 }]]) });
    const older = rec({ floor: 1, revoked: new Map([["a", { ...marks, asked: 1 }]]) });
    same(mergeRecords(older, newer), mergeRecords(newer, older));
  });

  it("a note last seen private wins a tie, and two places at one point vouch for nothing", () => {
    const shared = rec({ notes: new Map([["n", { up: 1, down: 0, key: 2, path: "p" }]]) });
    const back = rec({ notes: new Map([["n", { up: 1, down: 1, key: 0, path: "p" }]]) });
    expect(mergeRecords(shared, back).notes.get("n")).toMatchObject({ key: 0, path: "p" });
    const here = rec({ notes: new Map([["n", { up: 0, down: 3, key: 0, path: "here" }]]) });
    const there = rec({ notes: new Map([["n", { up: 0, down: 3, key: 0, path: "there" }]]) });
    expect(mergeRecords(here, there).notes.get("n")?.path).toBeNull();
  });
});

describe("the sealed form", () => {
  it("reads back what it wrote", () => {
    for (const r of SAMPLES) same(decodeRecord(encodeRecord(r)), r);
  });

  it("refuses a record it cannot read whole", () => {
    expect(() => decodeRecord("{}")).toThrow();
    expect(() => decodeRecord(JSON.stringify({ v: 2 }))).toThrow(/format/);
    const bad = JSON.parse(encodeRecord(EMPTY_RECORD)) as Record<string, unknown>;
    expect(() => decodeRecord(JSON.stringify({ ...bad, floor: "9" }))).toThrow(/malformed/);
    expect(() => decodeRecord(JSON.stringify({ ...bad, floor: -1 }))).toThrow(/malformed/);
    expect(() => decodeRecord(JSON.stringify({ ...bad, revoked: {} }))).toThrow(/malformed/);
  });
});

describe("the gate's mirror, taking in another tab's copy", () => {
  it("a change made while the record was being read is kept", () => {
    const g = createSealGate({ getAccountId: () => "A" });
    const owner = g.owner();
    owner.taken();
    g.owe();
    owner.absorb(rec({ floor: 4 }));
    expect(g.version()).toBe(4);
    expect(owner.owes()).toBe(true);
    expect(owner.isDirty()).toBe(true);
  });

  it("a click in another tab counts as a Disconnect here, so its wait cannot stick", () => {
    const g = createSealGate({ getAccountId: () => "A" });
    g.owner().absorb(rec({ revoked: new Map([["a", { ...marks, clicked: 1 }]]) }));
    expect(g.owner().pendingRevokes().includes("a")).toBe(true);
    expect(g.isDisconnecting("a")).toBe(false);
  });

  it("this page's own click waits for its lock, whatever the record says", () => {
    const g = createSealGate({ getAccountId: () => "A" });
    const owner = g.owner();
    owner.disconnectClicked("a");
    owner.absorb(owner.record());
    expect(g.isRevoked("a")).toBe(false);
    expect(g.isDisconnecting("a")).toBe(true);
    owner.revoke("a");
    expect(g.owner().pendingRevokes().includes("a")).toBe(true);
  });

  it("a pin another tab saw beside one disconnected here goes too", () => {
    const g = createSealGate({ getAccountId: () => "A" });
    const owner = g.owner();
    owner.revoke("a");
    owner.absorb(rec({ sameKey: new Map([["a", new Set(["b"])]]) }));
    expect(g.isRevoked("b")).toBe(true);
    expect(g.isDisconnectUnconfirmed("b")).toBe(true);
  });
});

describe("plain IndexedDB", () => {
  beforeEach(async () => {
    await new Promise<void>((resolve) => {
      const req = indexedDB.deleteDatabase("superstow-device");
      req.onsuccess = req.onerror = req.onblocked = () => resolve();
    });
  });

  it("a value is there on a new connection, once the write resolves", async () => {
    const a = createIdbBackend();
    expect(await a.get("x")).toBeUndefined();
    await a.set("x", "one");
    expect(await createIdbBackend().get("x")).toBe("one");
    await a.delete("x");
    expect(await createIdbBackend().get("x")).toBeUndefined();
  });

  it("a write that aborts rejects, so nothing counts as kept", async () => {
    const real = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function put() {
      throw new DOMException("quota", "QuotaExceededError");
    };
    try {
      await expect(createIdbBackend().set("x", "one")).rejects.toThrow();
    } finally {
      IDBObjectStore.prototype.put = real;
    }
  });

  it("asks the browser once to keep its storage, so eviction does not make this a new device", async () => {
    const persist = vi.fn(() => Promise.reject(new Error("refused")));
    vi.stubGlobal("navigator", { ...navigator, storage: { persist } });
    try {
      const backend = createIdbBackend();
      await backend.set("x", "one");
      await backend.set("x", "two");
      expect(persist).toHaveBeenCalledTimes(1);
      expect(await backend.get("x")).toBe("two");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("is apart from the drafts' database, so erasing those leaves it", async () => {
    await createIdbBackend().set("x", "kept");
    await new Promise<void>((resolve) => {
      const req = indexedDB.deleteDatabase("superstow");
      req.onsuccess = req.onerror = req.onblocked = () => resolve();
    });
    expect(await createIdbBackend().get("x")).toBe("kept");
  });

  describe("on a real transport", () => {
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
    const page = async () => {
      const api = createApiClient({ sessionStore: createTestSessionStore(), clientIdStore });
      const t = createHttpTransport({
        api,
        draftBackend: {} as never,
        deviceBackend: createIdbBackend(),
      });
      await t.unlock(SECRET);
      return t;
    };
    afterEach(() => vi.restoreAllMocks());

    it("holds the floor across a reload, sealed: its name and value say nothing", async () => {
      const server = installFakeServer(KDF);
      const t = await page();
      await t.folders.settings.set("secretfolder", "shared");
      const note = await t.notes.createNote({ body: "x", path: "secretfolder/a" });
      await t.bridges.resecure([]).then(() => expect(server.sharedKeyVersion()).toBe(2));
      t.lock();
      server.setSharedKeyVersion(1);
      const after = await page();
      await expect(after.notes.createNote({ body: "n", path: "secretfolder/n" })).rejects.toThrow(
        /older shared key/,
      );
      expect(note.note_id).toBeTruthy();

      const stored = await new Promise<Array<[string, string]>>((resolve, reject) => {
        const open = indexedDB.open("superstow-device");
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const db = open.result;
          const store = db.transaction("records").objectStore("records");
          const keys = store.getAllKeys();
          const values = store.getAll();
          values.onsuccess = () => {
            db.close();
            resolve(
              (keys.result as string[]).map(
                (k, i) => [k, values.result[i] as string] as const,
              ) as Array<[string, string]>,
            );
          };
        };
      });
      expect(stored).toHaveLength(1);
      const text = JSON.stringify(stored);
      for (const secret of [SECRET.accountId, "secretfolder", note.note_id]) {
        expect(text).not.toContain(secret);
      }
      after.lock();
    });
  });
});

describe("two tabs writing at once", () => {
  it("the record's Web Lock keeps a read and its write together, so neither copy is lost", async () => {
    const data = new Map<string, string>();
    const slow = {
      get: async (k: string) => {
        await new Promise((r) => setTimeout(r, 2));
        return data.get(k);
      },
      set: async (k: string, v: string) => {
        await new Promise((r) => setTimeout(r, 2));
        data.set(k, v);
      },
      delete: async () => undefined,
    };
    const vault = () =>
      createSealedVault({
        api: {} as never,
        getKey: () => new Uint8Array(32).fill(1),
        getAccountId: () => "A",
        deviceBackend: slow,
      });
    const [a, b, c] = [vault(), vault(), vault()];
    a.gate.owner().revoke("one");
    b.gate.owner().revoke("two");
    await Promise.all([a.syncRecord(), b.syncRecord()]);
    await c.openRecord();
    expect(c.gate.owner().pendingRevokes().includes("one")).toBe(true);
    expect(c.gate.owner().pendingRevokes().includes("two")).toBe(true);
  });

  it("a record that will not open is left as it is, and shared writes are refused", async () => {
    const data = new Map<string, string>();
    const store = {
      get: async (k: string) => data.get(k),
      set: async (k: string, v: string) => void data.set(k, v),
      delete: async () => undefined,
    };
    const open = () =>
      createSealedVault({
        api: {} as never,
        getKey: () => new Uint8Array(32).fill(1),
        getAccountId: () => "A",
        deviceBackend: store,
      });
    const a = open();
    a.gate.owner().revoke("one");
    await a.syncRecord();
    const [name] = [...data.keys()];
    data.set(name as string, "bm90IGFuIGVudmVsb3Bl");
    const b = open();
    await b.openRecord();
    expect(b.gate.shared()).toEqual({ ok: false, refusal: { code: "no_record" } });
    b.gate.owner().revoke("two");
    await b.syncRecord();
    expect(data.get(name as string)).toBe("bm90IGFuIGVudmVsb3Bl");
  });
});

describe("the record's lock", () => {
  it("gives up after its deadline, rather than hold a write back for good", async () => {
    vi.useFakeTimers();
    try {
      const stuck = withRecordLock("hung", () => new Promise(() => undefined));
      const seen = expect(stuck).rejects.toThrow(/did not answer/);
      await vi.advanceTimersByTimeAsync(RECORD_DEADLINE_MS + 1);
      await seen;
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("Forget this device", () => {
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

  /** Every record in the real IndexedDB store. */
  function records(): Promise<ReadonlyArray<unknown>> {
    return new Promise((resolve, reject) => {
      const open = indexedDB.open("superstow-device", 1);
      open.onerror = () => reject(open.error);
      open.onupgradeneeded = () => {
        open.result.createObjectStore("records");
      };
      open.onsuccess = () => {
        const db = open.result;
        const all = db.transaction("records").objectStore("records").getAll();
        all.onerror = () => reject(all.error);
        all.onsuccess = () => {
          db.close();
          resolve(all.result);
        };
      };
    });
  }

  function page() {
    return createHttpTransport({
      api: createApiClient({ sessionStore: createTestSessionStore(), clientIdStore }),
      draftBackend: {} as never,
      deviceBackend: createIdbBackend(),
    } as Parameters<typeof createHttpTransport>[0]);
  }

  async function clearRecords() {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const open = indexedDB.open("superstow-device", 1);
      open.onerror = () => reject(open.error);
      open.onupgradeneeded = () => {
        open.result.createObjectStore("records");
      };
      open.onsuccess = () => resolve(open.result);
    });
    await new Promise((resolve) => {
      const tx = db.transaction("records", "readwrite");
      tx.objectStore("records").clear();
      tx.oncomplete = resolve;
    });
    db.close();
  }

  beforeEach(async () => {
    localStorage.clear();
    clientIdStore.reset();
    installFakeServer(KDF);
    await clearRecords();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("leaves nothing of the record in IndexedDB, and locks", async () => {
    const t = page();
    await t.unlock(SECRET);
    await t.folders.settings.set("work", "shared");
    expect(await records()).toHaveLength(1);
    await t.forgetDevice();
    expect(await records()).toEqual([]);
    expect(t.isUnlocked()).toBe(false);
  });

  it("forgets it in the page too: an unlock starts again from nothing", async () => {
    const server = installFakeServer(KDF);
    const t = page();
    await t.unlock(SECRET);
    await t.folders.settings.set("work", "shared");
    const rules = { ...(server.docs.get("access_rules") as { payload: string; version: number }) };
    await t.folders.settings.set("work", "trusted");
    await t.forgetDevice();
    // Older sharing settings, which the record would have refused.
    server.docs.set("access_rules", rules);
    await t.unlock(SECRET);
    await expect(t.bridges.sharingBlocked()).resolves.toBeNull();
    expect((await t.folders.settings.list())[0]?.access).toBe("shared");
  });

  it("another tab does not put it back: it finds it gone, forgets it and locks", async () => {
    const first = page();
    const second = page();
    await first.unlock(SECRET);
    await second.unlock(SECRET);
    await first.folders.settings.set("work", "shared");
    await second.folders.settings.list();
    await first.forgetDevice();
    await second.folders.settings.list().catch(() => undefined);
    expect(await records()).toEqual([]);
    expect(second.isUnlocked()).toBe(false);
  });

  it("a tab that was locked at the time unlocks with nothing of it", async () => {
    const server = installFakeServer(KDF);
    const first = page();
    const second = page();
    await first.unlock(SECRET);
    await second.unlock(SECRET);
    await first.folders.settings.set("work", "shared");
    const rules = { ...(server.docs.get("access_rules") as { payload: string; version: number }) };
    await first.folders.settings.set("work", "trusted");
    await second.folders.settings.list();
    second.lock();
    await first.forgetDevice();
    server.docs.set("access_rules", rules);
    await second.unlock(SECRET);
    expect(second.isUnlocked()).toBe(true);
    // It holds the key: the finding did not lock it during its own unlock.
    await expect(second.notes.createNote({ body: "x", path: "own/x" })).resolves.toBeTruthy();
    // Its mirror held the higher mark. Kept, this would be refused.
    await expect(second.bridges.sharingBlocked()).resolves.toBeNull();
  });

  it("is refused when locked, and a failure to delete keeps the page as it was", async () => {
    const t = page();
    await expect(t.forgetDevice()).rejects.toThrow(/locked/);
    const broken = createHttpTransport({
      api: createApiClient({ sessionStore: createTestSessionStore(), clientIdStore }),
      draftBackend: {} as never,
      deviceBackend: {
        ...createIdbBackend(),
        delete: () => Promise.reject(new Error("no")),
      },
    } as Parameters<typeof createHttpTransport>[0]);
    await broken.unlock(SECRET);
    await expect(broken.forgetDevice()).rejects.toThrow();
    expect(broken.isUnlocked()).toBe(true);
    expect(await records()).toHaveLength(1);
  });

  it("does not touch another account's record, and needs no record that opens", async () => {
    const t = page();
    await t.unlock(SECRET);
    const other = createIdbBackend();
    await other.set("another-accounts-record", "sealed");
    await t.forgetDevice();
    expect(await records()).toEqual(["sealed"]);
    await other.delete("another-accounts-record");
  });
});
