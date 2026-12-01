/**
 * The note saver on its own, for what the editor's own tests do not show: a
 * save refused for want of room, and what a landed save hands back. The rest
 * of the save rules are proven through NoteEditor.
 */

import { createRoot } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiErrorResponse } from "@/lib/api/errors";
import type { NoteStructure } from "@/lib/api/types";
import { loadMarkdown } from "@/lib/editor/splice";
import { createNoteSaver, type NoteSaverProps } from "@/lib/notes/note-saver";
import { type DecryptedSnapshot, type PatchBodyInput, transport } from "@/lib/transport";

const HEAD: DecryptedSnapshot = { noteId: "n1", snapshotId: "s0", opCount: 0, body: "Hello" };

function saverFor(props: Partial<NoteSaverProps> = {}) {
  return createRoot((dispose) => {
    const saver = createNoteSaver({ initialSnapshot: HEAD, structure: null, ...props }, () => {});
    saver.open();
    return { saver, dispose };
  });
}

const typed = (markdown: string) => loadMarkdown(markdown).doc;

describe("createNoteSaver", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("says a save refused for want of room is full, and sends the next change", async () => {
    const patch = vi
      .spyOn(transport.notes, "patchBody")
      .mockRejectedValueOnce(
        new ApiErrorResponse(413, { code: "quota_exceeded", message: "Your plan is full" }),
      );
    const { saver, dispose } = saverFor();

    saver.change(typed("Hello world"));
    await vi.advanceTimersByTimeAsync(1500);
    expect(saver.state()).toBe("full");
    expect(saver.fullMessage()).toBe("Your plan is full");

    saver.change(typed("Hello"));
    await vi.advanceTimersByTimeAsync(1500);
    expect(patch).toHaveBeenCalledTimes(2);
    dispose();
  });

  it("hands on the saved text's structure, and goes quiet a beat after saving", async () => {
    vi.spyOn(transport.notes, "patchBody").mockImplementation(
      async (_id, input: PatchBodyInput) => ({
        noteId: "n1",
        snapshotId: "s1",
        opCount: input.opCount,
        body: input.body,
      }),
    );
    const onStructureChange = vi.fn<(next: NoteStructure) => void>();
    const { saver, dispose } = saverFor({ onStructureChange });

    saver.change(typed("Hello\n\n## Plan\n\nText"));
    await vi.advanceTimersByTimeAsync(1500);
    expect(saver.state()).toBe("saved");
    expect(saver.savedAt()).not.toBeNull();
    const sections = onStructureChange.mock.lastCall?.[0].sections ?? [];
    expect(sections.map((s) => s.heading)).toContain("Plan");

    await vi.advanceTimersByTimeAsync(2000);
    expect(saver.state()).toBe("idle");
    dispose();
  });
});
