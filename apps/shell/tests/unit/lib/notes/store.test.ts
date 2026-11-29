import { createRoot } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clientIdStore } from "@/lib/client-id";
import {
  _resetNotesStoreForTests,
  applyNoteMetadata,
  applyPathChanges,
  clearNoteOverlay,
  clearNoteOverlays,
  createNotesStore,
  enableNotesOnClient,
  refetchNotes,
  resetNotesStore,
} from "@/lib/notes/store";
import { _resetMockBusForTests, publish as publishWs } from "@/lib/realtime/bus";
import { sessionStore } from "@/lib/session";
import { transport } from "@/lib/transport";
import { seed } from "../../../support/fake-transport";
import { store as fakeStore } from "../../../support/fake-transport/store";
import { unlockForTest } from "../../../support/unlock";

beforeEach(async () => {
  sessionStore.signOut();
  seed();
  _resetNotesStoreForTests();
  _resetMockBusForTests();
  await unlockForTest();
});

afterEach(() => {
  sessionStore.signOut();
  _resetNotesStoreForTests();
  vi.restoreAllMocks();
});

/** Resolve once the store's resource has notes. */
async function loadedStore() {
  return createRoot(async (dispose) => {
    const store = createNotesStore();
    enableNotesOnClient();
    await vi.waitFor(() => expect(store.allNotes().length).toBeGreaterThan(0), { timeout: 3000 });
    return { store, dispose };
  });
}

describe("notes store — optimistic overlay", () => {
  it("applyNoteMetadata reflects a patch without a network refetch", async () => {
    const { store, dispose } = await loadedStore();
    const listSpy = vi.spyOn(transport.notes, "list");

    const before = store.allNotes().find((n) => n.note_id === "note-001");
    expect(before?.frontmatter.status).not.toBe("accepted");

    applyNoteMetadata("note-001", { frontmatter: { status: "accepted" } });

    const after = store.allNotes().find((n) => n.note_id === "note-001");
    expect(after?.frontmatter).toEqual({ status: "accepted" });
    // No list re-fetch was triggered by the optimistic patch.
    expect(listSpy).not.toHaveBeenCalled();
    dispose();
  });

  it("preserves object identity for notes that weren't patched", async () => {
    const { store, dispose } = await loadedStore();
    const otherBefore = store.allNotes().find((n) => n.note_id === "note-002");

    applyNoteMetadata("note-001", { frontmatter: { status: "accepted" } });

    const otherAfter = store.allNotes().find((n) => n.note_id === "note-002");
    // Same reference → `<For>` won't re-render this row.
    expect(otherAfter).toBe(otherBefore);
    dispose();
  });

  it("refetchNotes clears the overlay and re-fetches the list", async () => {
    const { store, dispose } = await loadedStore();
    applyNoteMetadata("note-001", { frontmatter: { status: "accepted" } });
    expect(store.allNotes().find((n) => n.note_id === "note-001")?.frontmatter.status).toBe(
      "accepted",
    );

    const listSpy = vi.spyOn(transport.notes, "list");
    refetchNotes();
    await vi.waitFor(() => expect(listSpy).toHaveBeenCalled());
    // The overlay is gone; the note reverts to the server's (unchanged) value.
    await vi.waitFor(() =>
      expect(store.allNotes().find((n) => n.note_id === "note-001")?.frontmatter.status).not.toBe(
        "accepted",
      ),
    );
    dispose();
  });
});

describe("notes store — overlay lifecycle", () => {
  it("clearNoteOverlay reverts one note without touching others' pending edits", async () => {
    const { store, dispose } = await loadedStore();
    applyNoteMetadata("note-001", { frontmatter: { status: "accepted" } });
    applyNoteMetadata("note-002", { path: "decisions/renamed" });

    clearNoteOverlay("note-001");

    // note-001 reverts to the server value; note-002's optimistic edit survives.
    expect(store.allNotes().find((n) => n.note_id === "note-001")?.frontmatter.status).not.toBe(
      "accepted",
    );
    expect(store.allNotes().find((n) => n.note_id === "note-002")?.path).toBe("decisions/renamed");
    dispose();
  });

  it("resetNotesStore clears the overlay (sign-out teardown)", async () => {
    const { store, dispose } = await loadedStore();
    applyNoteMetadata("note-001", { frontmatter: { status: "accepted" } });

    resetNotesStore();

    expect(store.allNotes().find((n) => n.note_id === "note-001")?.frontmatter.status).not.toBe(
      "accepted",
    );
    dispose();
  });
});

describe("notes store — realtime reconcile", () => {
  it("a remote note.updated (other origin) clears the overlay and refetches", async () => {
    const { store, dispose } = await loadedStore();
    // Local optimistic edit that a concurrent remote change would otherwise mask.
    applyNoteMetadata("note-001", { frontmatter: { status: "accepted" } });
    expect(store.allNotes().find((n) => n.note_id === "note-001")?.frontmatter.status).toBe(
      "accepted",
    );

    const listSpy = vi.spyOn(transport.notes, "list");
    // Another device's write — origin differs from this tab's client id.
    publishWs({ type: "note.updated", note_id: "note-001" }, "some-other-client");

    await vi.waitFor(() => expect(listSpy).toHaveBeenCalled(), { timeout: 2000 });
    await vi.waitFor(() =>
      expect(store.allNotes().find((n) => n.note_id === "note-001")?.frontmatter.status).not.toBe(
        "accepted",
      ),
    );
    dispose();
  });

  it("does not uncover an optimistic edit while its refetch is still in flight", async () => {
    // Another tab's or device's write triggers this reconcile path while a
    // local edit is still overlaid. Clearing the overlay at reconcile
    // time rather than when fresh data lands left the note rendering from the
    // stale pre-edit list for the length of the request: the edit appeared,
    // vanished, and came back. It was never lost, just uncovered too early.
    const { store, dispose } = await loadedStore();
    applyNoteMetadata("note-001", { frontmatter: { status: "accepted" } });

    // Hold the RECONCILE's fetch open, so the window between "refetch asked
    // for" and "refetch arrived" stays open for the assertion. Keyed off this
    // spy being called after the publish: a first version keyed off the
    // promise being created instead, which an unrelated in-flight list call
    // satisfied immediately, and the assertion then ran before the reconcile
    // had even fired.
    let release: (() => void) | undefined;
    const listSpy = vi.spyOn(transport.notes, "list").mockImplementation(
      () =>
        new Promise((resolve) => {
          release = () => resolve([]);
        }),
    );
    const before = listSpy.mock.calls.length;

    publishWs({ type: "note.updated", note_id: "note-001" }, "some-other-client");
    await vi.waitFor(() => expect(listSpy.mock.calls.length).toBeGreaterThan(before), {
      timeout: 2000,
    });

    // Mid-flight, with the replacement data demonstrably not yet arrived.
    expect(store.allNotes().find((n) => n.note_id === "note-001")?.frontmatter.status).toBe(
      "accepted",
    );

    release?.();
    dispose();
  });

  it("a remote change to one note preserves another note's pending overlay", async () => {
    const { store, dispose } = await loadedStore();
    applyNoteMetadata("note-001", { frontmatter: { status: "accepted" } });
    applyNoteMetadata("note-002", { path: "decisions/renamed" });

    const listSpy = vi.spyOn(transport.notes, "list");
    // Another device changed note-002 only.
    publishWs({ type: "note.updated", note_id: "note-002" }, "some-other-client");

    await vi.waitFor(() => expect(listSpy).toHaveBeenCalled(), { timeout: 2000 });
    // note-002 reconciles to the server value; note-001's in-flight edit survives.
    await vi.waitFor(() =>
      expect(store.allNotes().find((n) => n.note_id === "note-002")?.path).not.toBe(
        "decisions/renamed",
      ),
    );
    expect(store.allNotes().find((n) => n.note_id === "note-001")?.frontmatter.status).toBe(
      "accepted",
    );
    dispose();
  });

  it("an own note.updated (self origin) is excluded — no refetch, overlay survives", async () => {
    const { store, dispose } = await loadedStore();
    applyNoteMetadata("note-001", { frontmatter: { status: "accepted" } });

    const listSpy = vi.spyOn(transport.notes, "list");
    // Echo of this tab's own write — origin matches clientIdStore.get(), so the mock
    // bus excludes the store's subscriber (mirrors the server's exclusion).
    publishWs({ type: "note.updated", note_id: "note-001" }, clientIdStore.get());

    // Wait past the reconcile debounce (200ms) to be sure nothing fires.
    await new Promise((r) => setTimeout(r, 350));
    expect(listSpy).not.toHaveBeenCalled();
    expect(store.allNotes().find((n) => n.note_id === "note-001")?.frontmatter.status).toBe(
      "accepted",
    );
    dispose();
  });
});

describe("notes store - shared and debounced reads", () => {
  it("collapses a replayed burst of vault.changed events into one list download", async () => {
    // A connection's hello replays the account's recent history, which can be
    // hundreds of vault.changed events; each used to download the whole list.
    const { dispose } = await loadedStore();
    const listSpy = vi.spyOn(transport.notes, "list");
    for (let i = 0; i < 80; i++) publishWs({ type: "vault.changed" }, "another-tab");
    await vi.waitFor(() => expect(listSpy).toHaveBeenCalled(), { timeout: 2000 });
    await new Promise((r) => setTimeout(r, 400));
    expect(listSpy).toHaveBeenCalledTimes(1);
    dispose();
  });

  it("re-reads the list on a resync", async () => {
    // Sent when a reconnect cannot be replayed: whatever was missed is unknown.
    const { dispose } = await loadedStore();
    const listSpy = vi.spyOn(transport.notes, "list");
    publishWs({ type: "resync" }, "another-tab");
    await vi.waitFor(() => expect(listSpy).toHaveBeenCalledTimes(1), { timeout: 2000 });
    dispose();
  });

  it("gives every mounted store the same list instead of one download each", async () => {
    const listSpy = vi.spyOn(transport.notes, "list");
    await createRoot(async (dispose) => {
      const stores = Array.from({ length: 5 }, () => createNotesStore());
      enableNotesOnClient();
      await vi.waitFor(() => expect(stores.every((s) => s.allNotes().length > 0)).toBe(true), {
        timeout: 3000,
      });
      // A store mounting later in the same generation reuses the list too.
      const late = createNotesStore();
      await vi.waitFor(() => expect(late.allNotes().length).toBeGreaterThan(0));
      dispose();
    });
    expect(listSpy).toHaveBeenCalledTimes(1);
  });
});

describe("notes store - links by id become links by name", () => {
  it("rewrites a frontmatter id of a live note once the list lands, then stops", async () => {
    const note = fakeStore.notes.get("note-002");
    if (!note) throw new Error("seed changed");
    note.frontmatter = { ...note.frontmatter, project: "note-003", parent: "note-gone" };
    const migrate = vi.spyOn(transport.notes, "migrateIdLinks");

    const { store, dispose } = await loadedStore();
    await vi.waitFor(
      () =>
        expect(store.allNotes().find((n) => n.note_id === "note-002")?.frontmatter.project).toBe(
          "[[superstow-mvp]]",
        ),
      { timeout: 3000 },
    );
    expect(store.allNotes().find((n) => n.note_id === "note-002")?.frontmatter.parent).toBe(
      "note-gone",
    );
    refetchNotes();
    await new Promise((r) => setTimeout(r, 50));
    expect(migrate).toHaveBeenCalledTimes(1);
    dispose();
  });

  it("does nothing when no value is a note's id", async () => {
    const migrate = vi.spyOn(transport.notes, "migrateIdLinks");
    const { dispose } = await loadedStore();
    await new Promise((r) => setTimeout(r, 50));
    expect(migrate).not.toHaveBeenCalled();
    dispose();
  });
});

describe("notes store - notes that share a path are mended on opening", () => {
  it("renames the later of two notes at one path once the list lands, then stops", async () => {
    const first = fakeStore.notes.get("note-002");
    const later = fakeStore.notes.get("note-003");
    if (!first?.path || !later) throw new Error("seed changed");
    first.created_at = "2026-01-01T00:00:00Z";
    later.created_at = "2026-02-01T00:00:00Z";
    later.path = first.path.toUpperCase();
    const repair = vi.spyOn(transport.notes, "repairDuplicatePaths");

    const { store, dispose } = await loadedStore();
    await vi.waitFor(
      () =>
        expect(store.allNotes().find((n) => n.note_id === "note-003")?.path).toBe(
          `${first.path?.toUpperCase()} 2`,
        ),
      { timeout: 3000 },
    );
    expect(store.allNotes().find((n) => n.note_id === "note-002")?.path).toBe(first.path);
    refetchNotes();
    await new Promise((r) => setTimeout(r, 50));
    expect(repair).toHaveBeenCalledTimes(1);
    dispose();
  });

  it("does nothing when every path is its own", async () => {
    const repair = vi.spyOn(transport.notes, "repairDuplicatePaths");
    const { dispose } = await loadedStore();
    await new Promise((r) => setTimeout(r, 50));
    expect(repair).not.toHaveBeenCalled();
    dispose();
  });
});

describe("notes store - path changes keep links", () => {
  it("overlays the link rewrites a move causes, and takes them back on failure", async () => {
    const note = fakeStore.notes.get("note-002");
    if (!note) throw new Error("seed changed");
    note.frontmatter = { project: "[[projects/superstow-mvp|MVP]]" };
    const { store, dispose } = await loadedStore();

    const overlaid = applyPathChanges(
      store.allNotes(),
      new Map([["note-003", { path: "work/superstow-mvp" }]]),
      [],
    );
    expect(overlaid.sort()).toEqual(["note-002", "note-003"]);
    expect(store.allNotes().find((n) => n.note_id === "note-002")?.frontmatter).toEqual({
      project: "[[superstow-mvp|MVP]]",
    });

    clearNoteOverlays(overlaid);
    expect(store.allNotes().find((n) => n.note_id === "note-002")?.frontmatter).toEqual({
      project: "[[projects/superstow-mvp|MVP]]",
    });
    dispose();
  });

  it("does not overlay a private note's path into a note agents can read", async () => {
    const note = fakeStore.notes.get("note-002");
    if (!note) throw new Error("seed changed");
    note.frontmatter = { project: "[[superstow-mvp]]" };
    const { store, dispose } = await loadedStore();

    // From "decisions", "mock-layer" names note-002 itself, so only the path
    // would reach the renamed note.
    const overlaid = applyPathChanges(
      store.allNotes(),
      new Map([["note-003", { path: "private/mock-layer" }]]),
      [{ folder_path: "decisions", access: "shared", kind: "folder" }],
    );
    expect(overlaid).toEqual(["note-003"]);
    expect(store.allNotes().find((n) => n.note_id === "note-002")?.frontmatter).toEqual({
      project: "[[superstow-mvp]]",
    });
    clearNoteOverlays(overlaid);
    dispose();
  });

  it("overlays no link rewrite before the rules load, but names the notes to reconcile", async () => {
    const note = fakeStore.notes.get("note-002");
    if (!note) throw new Error("seed changed");
    note.frontmatter = { project: "[[superstow-mvp]]" };
    const { store, dispose } = await loadedStore();

    const overlaid = applyPathChanges(
      store.allNotes(),
      new Map([["note-003", { path: "private/mock-layer" }]]),
      null,
    );
    expect(overlaid.sort()).toEqual(["note-002", "note-003"]);
    expect(store.allNotes().find((n) => n.note_id === "note-003")?.path).toBe("private/mock-layer");
    expect(store.allNotes().find((n) => n.note_id === "note-002")?.frontmatter).toEqual({
      project: "[[superstow-mvp]]",
    });
    clearNoteOverlays(overlaid);
    dispose();
  });
});
