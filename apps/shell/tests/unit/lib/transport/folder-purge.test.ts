/**
 * Deleting a trashed folder for good takes the trashed notes under it, in the
 * same write: through the real transport, down to what the server holds.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Transport } from "@/lib/transport/types";
import { type FakeServer, installFakeServer } from "./fake-server";
import { TEST_KDF as KDF, unlockedHttpTransport as unlocked } from "./harness";

describe("deleting a trashed folder for good", () => {
  let server: FakeServer;
  let transport: Transport;

  beforeEach(async () => {
    server = installFakeServer(KDF);
    transport = await unlocked();
  });

  afterEach(() => {
    transport.lock();
    vi.restoreAllMocks();
  });

  const trashedNoteIds = async () =>
    (await transport.notes.list({ include_deleted: true }))
      .filter((n) => n.deleted_at !== null)
      .map((n) => n.note_id)
      .sort();

  it("empties the bin of the notes that went to the trash with it", async () => {
    const a = await transport.notes.createNote({ body: "a", path: "work/a" });
    const b = await transport.notes.createNote({ body: "b", path: "work/sub/b" });
    const beside = await transport.notes.createNote({ body: "c", path: "worker/c" });
    await transport.folders.dirs.delete("work");
    await transport.notes.delete(beside.note_id);

    await transport.folders.dirs.purge("work");

    expect(await trashedNoteIds()).toEqual([beside.note_id]);
    expect(server.notes.has(a.note_id)).toBe(false);
    expect(server.notes.has(b.note_id)).toBe(false);
    const folders = await transport.folders.dirs.list({ include_deleted: true });
    expect(folders.filter((f) => f.deleted_at !== null)).toEqual([]);
  });

  it("takes a note trashed on its own under the folder's path too", async () => {
    const own = await transport.notes.createNote({ body: "a", path: "work/own" });
    await transport.notes.delete(own.note_id);
    await transport.notes.createNote({ body: "b", path: "work/b" });
    await transport.folders.dirs.delete("work");

    await transport.folders.dirs.purge("work");

    expect(await trashedNoteIds()).toEqual([]);
  });

  it("takes only the notes it was given, and never a live one", async () => {
    const told = await transport.notes.createNote({ body: "a", path: "work/a" });
    const later = await transport.notes.createNote({ body: "b", path: "work/b" });
    await transport.folders.dirs.delete("work");
    // Brought back meanwhile: it is live again, so it must not go.
    await transport.notes.restore(later.note_id);

    await transport.folders.dirs.purge("work", { notes: [told.note_id, later.note_id] });

    expect(server.notes.has(told.note_id)).toBe(false);
    expect(server.notes.has(later.note_id)).toBe(true);
    expect((await transport.notes.list()).map((n) => n.note_id)).toContain(later.note_id);
  });
});
