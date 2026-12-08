/**
 * Unsaved note text kept on this device, through the real transport on the fake
 * server, over the real IndexedDB code (on fake-indexeddb, as jsdom has none).
 */

import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  adForNoteMeta,
  adForSnapshot,
  adForWorkingCopy,
  encryptEnvelope,
  sharedKeyFor,
} from "@/lib/crypto";
import { encodeMeta } from "@/lib/notes/sealed-meta";
import { createIdbKv, createMemoryKv, type ScannableKv } from "@/lib/transport/idb-kv";
import type { NoteDraft, Transport } from "@/lib/transport/types";
import { type FakeServer, installFakeServer } from "./fake-server";
import { contentKey, TEST_KDF as KDF, unlockedHttpTransport } from "./harness";

const TEXT = "words nobody else may read";

/** The database review drafts are in already, in every browser that has some. */
const browserStore = () => createIdbKv("superstow", "review-working-copies");

describe("unsaved note text on this device", () => {
  let server: FakeServer;
  let store: ScannableKv;
  const records = new Map<string, string>();

  /** A page of this browser, unlocked: its storage outlives it. */
  const page = () =>
    unlockedHttpTransport({ draftBackend: store, deviceBackend: createMemoryKv(records) });

  const draftOf = (noteId: string, over: Partial<NoteDraft> = {}): NoteDraft => ({
    noteId,
    id: "editor-1",
    body: TEXT,
    baseSnapshotId: "snap-1",
    typedPrivate: false,
    updatedAt: 1,
    ...over,
  });

  beforeEach(() => {
    records.clear();
    store = browserStore();
    server = installFakeServer(KDF);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const key of await store.keys("")) await store.delete(key);
  });

  it("comes back after a reload, and only with the key it was sealed under", async () => {
    const before = await page();
    server.calls.length = 0;
    await before.noteDrafts.save(draftOf("note-a", { updatedAt: 5 }));
    await before.noteDrafts.save(
      draftOf("note-a", { id: "editor-2", body: "newer", updatedAt: 9 }),
    );
    await before.noteDrafts.save(draftOf("note-b", { body: "another note's" }));
    expect(server.calls).toEqual([]);

    for (const key of await store.keys("")) {
      const value = (await store.get(key)) as string;
      expect(key + value + atob(value)).not.toMatch(/words|newer|another/);
    }

    before.lock();
    expect(await before.noteDrafts.list("note-a")).toEqual([]);
    await expect(before.noteDrafts.save(draftOf("note-a"))).rejects.toThrow(/locked/);

    const after = await page();
    expect((await after.noteDrafts.list("note-a")).map((d) => d.body)).toEqual(["newer", TEXT]);

    // Another account on this browser opens none of it.
    installFakeServer(KDF);
    const other = await page();
    expect(await other.noteDrafts.list("note-a")).toEqual([]);
  });

  it("is kept when asked for just before a lock", async () => {
    const t = await page();
    const keeping = t.noteDrafts.save(draftOf("note-a"));
    t.lock();
    await keeping;
    expect(await (await page()).noteDrafts.list("note-a")).toHaveLength(1);
  });

  it("is a record of its own role: no review draft opens as one, nor the reverse", async () => {
    const t = await page();
    const key = await contentKey(server);
    const asReview = JSON.stringify({ body: TEXT, frontmatter: {}, path: null, updatedAt: 1 });
    const review = encryptEnvelope(asReview, key, adForWorkingCopy("note-a"));
    await t.noteDrafts.save(draftOf("note-a"));
    const [slot] = await store.keys("");
    const mine = (await store.get(slot as string)) as string;

    await store.set("note-a", mine);
    expect(await t.drafts.load("note-a")).toBeNull();
    await store.set(slot as string, review);
    expect(await t.noteDrafts.list("note-a")).toEqual([]);

    // A review draft already in this browser still opens, beside a note's.
    await t.noteDrafts.save(draftOf("note-a"));
    await store.set("note-a", review);
    expect(await t.drafts.load("note-a")).toMatchObject({ body: TEXT });
    expect(await t.noteDrafts.list("note-a")).toHaveLength(1);
  });

  it("stays deleted when a slow write of it was asked for first", async () => {
    let release = () => {};
    const slow = new Promise<void>((resolve) => {
      release = resolve;
    });
    const real = store;
    store = {
      ...real,
      set: async (key, value) => {
        await slow;
        await real.set(key, value);
      },
    };
    const t = await page();
    const writes = [
      t.noteDrafts.save(draftOf("note-a")),
      t.noteDrafts.save(draftOf("note-a", { body: "later" })),
      t.noteDrafts.delete("note-a", "editor-1"),
    ];
    release();
    await Promise.all(writes);
    expect(await real.keys("")).toEqual([]);
  });

  it.each([
    ["a note", (t: Transport, noteId: string) => t.notes.purge(noteId)],
    ["the folder it was in", (t: Transport) => t.folders.dirs.purge("work")],
  ])("goes when %s is deleted for good", async (_what, purge) => {
    const t = await page();
    const gone = await t.notes.createNote({ body: "a", path: "work/a" });
    const kept = await t.notes.createNote({ body: "b", path: "own/b" });
    for (const note of [gone, kept]) await t.noteDrafts.save(draftOf(note.note_id));
    await t.folders.dirs.delete("work");
    await purge(t, gone.note_id);
    await vi.waitFor(async () => {
      expect(await t.noteDrafts.list(gone.note_id)).toEqual([]);
      expect(await t.noteDrafts.list(kept.note_id)).toHaveLength(1);
    });
  });

  // The head the text was typed on, by id, served again under a shared key: after
  // a reload only the draft knows this device read it under the content key.
  it("typed while its note was private is not saved under a shared key after a reload", async () => {
    const before = await page();
    await before.folders.settings.set("work", "shared");
    const note = await before.notes.createNote({ body: "secret", path: "own/a" });
    await before.notes.list();
    const typedOn = await before.notes.readBody(note.note_id, { fresh: true, opened: true });
    await before.noteDrafts.save(draftOf(note.note_id, { baseSnapshotId: typedOn.snapshotId }));
    before.lock();

    const key = sharedKeyFor(await contentKey(server), 1);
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
      snapshot_id: typedOn.snapshotId,
      payload: encryptEnvelope(
        new TextEncoder().encode("forged"),
        key,
        adForSnapshot(note.note_id, typedOn.snapshotId),
      ),
      op_count: 0,
      seal_key: 1,
    };

    const after = await page();
    await after.notes.list();
    const read = await after.notes.readBody(note.note_id, { fresh: true, opened: true });
    const [draft] = await after.noteDrafts.list(note.note_id);
    server.calls.length = 0;
    await expect(
      after.notes.patchBody(note.note_id, {
        body: TEXT,
        opCount: read.opCount + 1,
        previousSnapshotId: read.snapshotId,
        typedOn: (draft as NoteDraft).baseSnapshotId,
      }),
    ).rejects.toThrow(/typed while the note was private/);
    expect(server.calls.filter((c) => c.method === "PATCH")).toEqual([]);
  });

  /** Save `body` over the note's head as `t` reads it now. */
  async function write(t: Transport, noteId: string, body: string) {
    const head = await t.notes.readBody(noteId, { fresh: true });
    await t.notes.patchBody(noteId, {
      body,
      previousSnapshotId: head.snapshotId,
      opCount: head.opCount + 1,
    });
  }

  // An editor with nothing unsaved on a head may build on the re-seal this page made
  // of it, and only while that re-seal is still the note's head as this page knows it.
  it.each([
    { what: "shared here", after: async () => {}, follows: true, asksFirst: true },
    {
      what: "shared and taken back here",
      after: (t: Transport) => t.folders.settings.set("own", null),
      follows: true,
    },
    {
      what: "shared, saved and taken back here",
      after: async (t: Transport, noteId: string) => {
        await write(t, noteId, "Hello two");
        await t.folders.settings.set("own", null);
      },
      follows: false,
    },
    {
      what: "shared here, then written in another tab",
      after: async (t: Transport, noteId: string) => {
        const other = await page();
        await other.notes.list();
        await write(other, noteId, "theirs");
        other.lock();
        await t.notes.list();
      },
      follows: false,
    },
  ])("a head read before a note was $what is moved on only to this page's own head", async ({
    after,
    follows,
    asksFirst = false,
  }) => {
    const t = await page();
    const note = await t.notes.createNote({ body: "Hello", path: "own/a" });
    await t.notes.list();
    const read = await t.notes.readBody(note.note_id, { fresh: true, opened: true });
    await t.folders.settings.set("own", "shared");
    await after(t, note.note_id);

    const moved = t.notes.resealedHere(note.note_id, read.snapshotId);
    expect(moved).toBe(follows ? server.notes.get(note.note_id)?.snapshot.snapshot_id : null);
    if (!asksFirst || moved === null) return;
    // Text typed while it was private, saved by hand on the head this page shared it
    // to: the person is asked about that text first, so the save alone never shares it.
    server.calls.length = 0;
    await expect(
      t.notes.patchBody(note.note_id, {
        body: "Hello typed while private",
        previousSnapshotId: moved,
        opCount: read.opCount + 1,
        typedPrivate: true,
        asked: true,
      }),
    ).rejects.toThrow(/typed while the note was private/);
    expect(server.calls.filter((c) => c.method === "PATCH")).toEqual([]);
  });
});
