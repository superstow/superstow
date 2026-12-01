/**
 * The note saver on its own, for what neither a person nor the editor's own
 * tests can see: what a landed save hands back to the editor's caller. The
 * rest of the save rules are proven through NoteEditor.
 */

import { createRoot } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NoteStructure } from "@/lib/api/types";
import { loadMarkdown } from "@/lib/editor/splice";
import { createNoteSaver } from "@/lib/notes/note-saver";
import { type DecryptedSnapshot, type PatchBodyInput, transport } from "@/lib/transport";

const HEAD: DecryptedSnapshot = { noteId: "n1", snapshotId: "s0", opCount: 0, body: "Hello" };

describe("createNoteSaver", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("hands on the structure of the text it saved", async () => {
    vi.spyOn(transport.notes, "patchBody").mockImplementation(
      async (_id, input: PatchBodyInput) => ({
        noteId: "n1",
        snapshotId: "s1",
        opCount: input.opCount,
        body: input.body,
      }),
    );
    const onStructureChange = vi.fn<(next: NoteStructure) => void>();
    const { saver, dispose } = createRoot((dispose) => {
      const saver = createNoteSaver(
        { initialSnapshot: HEAD, structure: null, onStructureChange },
        () => {},
      );
      saver.open();
      return { saver, dispose };
    });

    saver.change(loadMarkdown("Hello\n\n## Plan\n\nText").doc);
    await vi.advanceTimersByTimeAsync(1500);
    const sections = onStructureChange.mock.lastCall?.[0].sections ?? [];
    expect(sections.map((s) => s.heading)).toContain("Plan");
    dispose();
  });
});
