/**
 * A note's history through the web transport: the server lists versions and
 * hands them over sealed; this page opens each with the key it was sealed
 * under, and a restore is a save like any other, through the same checks.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EnvelopeError } from "@/lib/transport/errors";
import type { DecryptedSnapshot, Transport } from "@/lib/transport/types";
import { type FakeServer, installFakeServer } from "./fake-server";
import { intercept, json, TEST_KDF as KDF, unlockedHttpTransport } from "./harness";

describe("note history", () => {
  let server: FakeServer;
  let transport: Transport;

  beforeEach(async () => {
    server = installFakeServer(KDF);
    transport = await unlockedHttpTransport();
  });
  afterEach(() => vi.restoreAllMocks());

  const save = (head: DecryptedSnapshot, body: string) =>
    transport.notes.patchBody(head.noteId, {
      body,
      previousSnapshotId: head.snapshotId,
      opCount: head.opCount + 1,
    });

  /** A note in `work` written "draft" then "private" while the folder was
   *  private; then shared, which re-sealed its head, and written "first shared"
   *  and "second shared" under shared key 1; then the key moved to 2, which
   *  re-sealed the head only. */
  async function noteAcrossKeys(): Promise<DecryptedSnapshot> {
    const made = await transport.notes.createNote({ body: "draft", path: "work/plan" });
    await save(await transport.notes.readBody(made.note_id, { opened: true }), "private");
    await transport.folders.settings.set("work", "shared");
    let head = await transport.notes.readBody(made.note_id, { opened: true });
    head = await save(head, "first shared");
    head = await save(head, "second shared");
    await transport.bridges.resecure([]);
    expect(server.sharedKeyVersion()).toBe(2);
    return transport.notes.readBody(made.note_id, { fresh: true, opened: true });
  }

  /** The note's versions, newest first, as this page opens them. */
  async function texts(noteId: string): Promise<string[]> {
    const page = await transport.notes.history(noteId);
    return Promise.all(page.versions.map((v) => transport.notes.readVersion(noteId, v.snapshotId)));
  }

  it("opens every version, under whichever key sealed it, the newest first", async () => {
    const head = await noteAcrossKeys();
    const page = await transport.notes.history(head.noteId);
    expect(page.versions.map((v) => v.current)).toEqual([true, false, false, false]);
    expect(page.sessionGapMs).toBe(600_000);
    expect(page.kept).toBeNull();
    const keys = page.versions.map(
      (v) =>
        [
          ...(server.notes.get(head.noteId)?.earlier ?? []),
          server.notes.get(head.noteId)?.snapshot,
        ].find((s) => s?.snapshot_id === v.snapshotId)?.seal_key,
    );
    // The head under the key now; the two before under the older shared key, the
    // first of them re-sealed when the folder was shared; the first under the
    // content key alone.
    expect(keys).toEqual([2, 1, 1, 0]);
    expect(await texts(head.noteId)).toEqual(["second shared", "first shared", "private", "draft"]);
  });

  it("says a version will not open when the server sends other bytes for it", async () => {
    const made = await transport.notes.createNote({ body: "one", path: "own/plan" });
    const head = await save(await transport.notes.readBody(made.note_id), "two");
    const [, older] = (await transport.notes.history(made.note_id)).versions;
    // The head's sealed bytes, sent as the older version: its own id is bound in.
    const headBytes = server.notes.get(made.note_id)?.snapshot.payload;
    intercept((method, path) =>
      method === "GET" && path === `/notes/${made.note_id}/versions/${older?.snapshotId}`
        ? json(200, {
            note_id: made.note_id,
            snapshot_id: older?.snapshotId,
            ciphertext: headBytes,
            seal_key: 0,
            nonce: "",
            associated_data: "",
            op_count: 0,
            created_at: "2026-10-10T00:00:00Z",
          })
        : null,
    );
    await expect(
      transport.notes.readVersion(made.note_id, older?.snapshotId ?? ""),
    ).rejects.toBeInstanceOf(EnvelopeError);
    expect(head.body).toBe("two");
  });

  it("restores a version as a new save under the note's key now, and keeps the one it replaced", async () => {
    const head = await noteAcrossKeys();
    const first = (await transport.notes.history(head.noteId)).versions[1];
    const restored = await transport.notes.restoreVersion(head.noteId, {
      snapshotId: first?.snapshotId ?? "",
      previousSnapshotId: head.snapshotId,
      opCount: head.opCount + 1,
    });

    expect(restored.body).toBe("first shared");
    const patch = server.calls.filter((c) => c.method === "PATCH").at(-1);
    expect((patch?.body?.snapshot as { seal_key: number }).seal_key).toBe(2);
    expect(await texts(head.noteId)).toEqual([
      "first shared",
      "second shared",
      "first shared",
      "private",
      "draft",
    ]);
  });

  it("will not restore text written while the note was private into the note shared now", async () => {
    const head = await noteAcrossKeys();
    // "draft": sealed under the content key alone, before the folder was shared.
    const privateOnly = (await transport.notes.history(head.noteId)).versions.at(-1);
    const patches = () => server.calls.filter((c) => c.method === "PATCH").length;
    const before = patches();

    await expect(
      transport.notes.restoreVersion(head.noteId, {
        snapshotId: privateOnly?.snapshotId ?? "",
        previousSnapshotId: head.snapshotId,
        opCount: head.opCount + 1,
      }),
    ).rejects.toThrow(/written while the note was private/);
    expect(patches()).toBe(before);
  });

  it("is refused as a save is: on a moved head, and on a full account", async () => {
    const made = await transport.notes.createNote({ body: "one", path: "own/plan" });
    const head = await save(await transport.notes.readBody(made.note_id), "two");
    const older = (await transport.notes.history(made.note_id)).versions[1];
    const restore = (previousSnapshotId: string) =>
      transport.notes.restoreVersion(made.note_id, {
        snapshotId: older?.snapshotId ?? "",
        previousSnapshotId,
        opCount: head.opCount + 1,
      });

    await expect(restore("snap_stale")).rejects.toMatchObject({ code: "conflict" });
    intercept((method) =>
      method === "PATCH"
        ? json(402, { code: "quota_exceeded", message: "your free storage is full" })
        : null,
    );
    await expect(restore(head.snapshotId)).rejects.toMatchObject({ code: "quota_exceeded" });
  });
});
