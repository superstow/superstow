import { createRoot } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clientIdStore } from "@/lib/client-id";
import {
  _resetNotesStoreForTests,
  applyNoteMetadata,
  clearNoteOverlay,
  createNotesStore,
  enableNotesOnClient,
  refetchNotes,
  resetNotesStore,
} from "@/lib/notes/store";
import { _resetMockBusForTests, publish as publishWs } from "@/lib/realtime/bus";
import { sessionStore } from "@/lib/session";
import { transport } from "@/lib/transport";
import { install } from "../../../support/fake-engine";

beforeEach(async () => {
  (globalThis as { window?: object }).window ??= {};
  (window as unknown as Record<string, unknown>).__mvMockLatency = false;
  sessionStore.signOut();
  await install();
  _resetNotesStoreForTests();
  _resetMockBusForTests();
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
    // The desktop bus forwards an app's OWN writes back to it, so a local edit
    // reliably triggers this reconcile path. Clearing the overlay at reconcile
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
