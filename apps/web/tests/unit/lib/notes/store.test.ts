import { createRoot } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "@/lib/api/client";
import { install } from "@/lib/api/mock/install";
import {
  _resetNotesStoreForTests,
  applyNoteMetadata,
  clearNoteOverlay,
  createNotesStore,
  enableNotesOnClient,
  refetchNotes,
  resetNotesStore,
} from "@/lib/notes/store";
import { clearBearer } from "@/lib/session";

beforeEach(async () => {
  (globalThis as { window?: object }).window ??= {};
  (window as unknown as Record<string, unknown>).__mvMockLatency = false;
  clearBearer();
  await install();
  _resetNotesStoreForTests();
});

afterEach(() => clearBearer());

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
    const listSpy = vi.spyOn(api.notes, "list");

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

    const listSpy = vi.spyOn(api.notes, "list");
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
