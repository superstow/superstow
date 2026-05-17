/**
 * Integration test for the editor + save flow. Drives the surface by
 * intercepting `api.notes.patch` and reading back what would have hit
 * the wire, then exercising debounce/⌘S/conflict via the ProseMirror
 * contenteditable.
 */

import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NoteEditor } from "@/components/notes/NoteEditor";
import { api } from "@/lib/api/client";
import { ApiErrorResponse } from "@/lib/api/errors";
import type { NotePatchRequest, NoteSnapshot } from "@/lib/api/types";
import { adForSnapshot, decryptEnvelope } from "@/lib/crypto";

const CONTENT_KEY = new Uint8Array(32).fill(0x42);
const NOTE_ID = "note-test";
const INITIAL_SNAPSHOT_ID = "snap-initial";

function makeSnapshot(): NoteSnapshot {
  return {
    note_id: NOTE_ID,
    snapshot_id: INITIAL_SNAPSHOT_ID,
    ciphertext: "",
    nonce: "",
    associated_data: "",
    op_count: 0,
    created_at: "2026-05-17T00:00:00Z",
  };
}

describe("NoteEditor", () => {
  // biome-ignore lint/suspicious/noExplicitAny: vi.SpyInstance generic gymnastics
  let patchSpy: any;

  beforeEach(() => {
    vi.useFakeTimers();
    patchSpy = vi.spyOn(api.notes, "patch");
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function typeInEditor(text: string) {
    const surface = screen.getByTestId("note-editor-surface");
    // ProseMirror creates a contenteditable child. Type via DOM input.
    const editable = surface.querySelector<HTMLElement>("[contenteditable]");
    if (!editable) throw new Error("editor contenteditable not found");
    editable.focus();
    // Insert text via execCommand fallback — jsdom doesn't implement it,
    // so dispatch an InputEvent that PM's view handler picks up.
    editable.textContent = (editable.textContent ?? "") + text;
    fireEvent.input(editable, { bubbles: true });
  }

  it("debounces saves and encrypts under the new snapshot's AD", async () => {
    patchSpy.mockImplementation(async (_id: string, body: NotePatchRequest) => {
      return {
        ...body.snapshot,
        note_id: NOTE_ID,
        snapshot_id: body.snapshot.snapshot_id,
        created_at: "2026-05-17T00:00:01Z",
      } as NoteSnapshot;
    });

    render(() => (
      <NoteEditor
        initialSnapshot={makeSnapshot()}
        initialBody="Hello"
        contentKey={CONTENT_KEY}
        noteType="capture"
        frontmatter={{}}
        structure={null}
      />
    ));

    typeInEditor(" world");
    expect(patchSpy).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1500);
    await waitFor(() => expect(patchSpy).toHaveBeenCalledTimes(1));

    const body = patchSpy.mock.calls[0]![1] as NotePatchRequest;
    expect(body.previous_snapshot_id).toBe(INITIAL_SNAPSHOT_ID);
    expect(body.snapshot.snapshot_id).toMatch(/.+/);

    const ad = adForSnapshot(NOTE_ID, body.snapshot.snapshot_id);
    const plain = decryptEnvelope(body.snapshot.ciphertext, CONTENT_KEY, ad);
    const text = new TextDecoder().decode(plain);
    expect(text).toContain("world");
  });

  it("collapses rapid keystrokes into a single PATCH", async () => {
    patchSpy.mockResolvedValue({
      ...makeSnapshot(),
      snapshot_id: "snap-next",
    });

    render(() => (
      <NoteEditor
        initialSnapshot={makeSnapshot()}
        initialBody="a"
        contentKey={CONTENT_KEY}
        noteType="capture"
        frontmatter={{}}
        structure={null}
      />
    ));

    typeInEditor("b");
    typeInEditor("c");
    typeInEditor("d");
    await vi.advanceTimersByTimeAsync(1500);
    await waitFor(() => expect(patchSpy).toHaveBeenCalledTimes(1));
  });

  it("renders the conflict banner and fires onConflictReload on 409", async () => {
    patchSpy.mockRejectedValue(
      new ApiErrorResponse(409, {
        code: "conflict",
        message: "stale",
      }),
    );
    const onConflictReload = vi.fn();

    render(() => (
      <NoteEditor
        initialSnapshot={makeSnapshot()}
        initialBody="Hello"
        contentKey={CONTENT_KEY}
        noteType="capture"
        frontmatter={{}}
        structure={null}
        onConflictReload={onConflictReload}
      />
    ));

    typeInEditor(" world");
    await vi.advanceTimersByTimeAsync(1500);
    await waitFor(() => expect(patchSpy).toHaveBeenCalled());

    await waitFor(() => expect(screen.getByText(/changed elsewhere/i)).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: /reload/i }));
    expect(onConflictReload).toHaveBeenCalled();
  });
});
