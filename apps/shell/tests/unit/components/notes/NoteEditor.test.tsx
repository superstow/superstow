/**
 * Integration test for the editor + save flow. Drives the surface by
 * intercepting `transport.notes.patchBody` and reading back the plaintext it
 * would seal, then exercising debounce/⌘S/conflict via the ProseMirror
 * contenteditable. (The seal itself is covered by the transport's round-trip
 * seam test; here we only assert the editor hands over the right plaintext.)
 */

import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { createSignal } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NoteEditor } from "@/components/notes/NoteEditor";
import { ApiErrorResponse } from "@/lib/api/errors";
import { type DecryptedSnapshot, type PatchBodyInput, transport } from "@/lib/transport";

const NOTE_ID = "note-test";
const INITIAL_SNAPSHOT_ID = "snap-initial";

function makeSnapshot(body = ""): DecryptedSnapshot {
  return { noteId: NOTE_ID, snapshotId: INITIAL_SNAPSHOT_ID, opCount: 0, body };
}

describe("NoteEditor", () => {
  // biome-ignore lint/suspicious/noExplicitAny: vi.SpyInstance generic gymnastics
  let patchSpy: any;

  beforeEach(() => {
    vi.useFakeTimers();
    patchSpy = vi.spyOn(transport.notes, "patchBody");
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

  it("debounces saves and hands the plaintext body to patchBody", async () => {
    patchSpy.mockImplementation(
      async (_id: string, input: PatchBodyInput): Promise<DecryptedSnapshot> => ({
        noteId: NOTE_ID,
        snapshotId: "snap-new",
        opCount: input.opCount,
        body: input.body,
      }),
    );

    render(() => <NoteEditor initialSnapshot={makeSnapshot("Hello")} structure={null} />);

    typeInEditor(" world");
    expect(patchSpy).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1500);
    await waitFor(() => expect(patchSpy).toHaveBeenCalledTimes(1));

    expect(patchSpy.mock.calls[0]?.[0]).toBe(NOTE_ID);
    const input = patchSpy.mock.calls[0]?.[1] as PatchBodyInput;
    expect(input.previousSnapshotId).toBe(INITIAL_SNAPSHOT_ID);
    expect(input.opCount).toBe(1);
    expect(input.body).toContain("world");
  });

  it("collapses rapid keystrokes into a single PATCH", async () => {
    patchSpy.mockResolvedValue({
      noteId: NOTE_ID,
      snapshotId: "snap-next",
      opCount: 1,
      body: "a",
    } satisfies DecryptedSnapshot);

    render(() => <NoteEditor initialSnapshot={makeSnapshot("a")} structure={null} />);

    typeInEditor("b");
    typeInEditor("c");
    typeInEditor("d");
    await vi.advanceTimersByTimeAsync(1500);
    await waitFor(() => expect(patchSpy).toHaveBeenCalledTimes(1));
  });

  it("says the note was deleted, rather than a bare failure, on a 404 save", async () => {
    patchSpy.mockRejectedValue(new ApiErrorResponse(404, { code: "not_found", message: "gone" }));

    render(() => <NoteEditor initialSnapshot={makeSnapshot("Hello")} structure={null} />);

    typeInEditor(" world");
    await vi.advanceTimersByTimeAsync(1500);
    await waitFor(() => expect(screen.getByTestId("editor-gone")).toBeInTheDocument());
    expect(screen.getByText("Not saved: note deleted")).toBeInTheDocument();
    expect(screen.queryByText("Save failed")).toBeNull();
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
        initialSnapshot={makeSnapshot("Hello")}
        structure={null}
        onConflictReload={onConflictReload}
      />
    ));

    typeInEditor(" world");
    await vi.advanceTimersByTimeAsync(1500);
    await waitFor(() => expect(patchSpy).toHaveBeenCalled());

    await waitFor(() => expect(screen.getByText(/changed somewhere else/i)).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: /discard mine/i }));
    expect(onConflictReload).toHaveBeenCalled();
  });

  /**
   * A conflict must be a decision, not a dead end. Offering only a reload threw
   * away whatever the user had just typed, so both options name the work they
   * cost and the banner says the unsaved version is still there.
   */
  it("says the user's version is not lost, and offers to keep it", async () => {
    patchSpy.mockRejectedValue(new ApiErrorResponse(409, { code: "conflict", message: "stale" }));

    render(() => (
      <NoteEditor
        initialSnapshot={makeSnapshot("Hello")}
        structure={null}
        onConflictReload={vi.fn()}
        onConflictKeepMine
      />
    ));

    typeInEditor(" world");
    await vi.advanceTimersByTimeAsync(1500);
    await waitFor(() => expect(patchSpy).toHaveBeenCalled());

    expect(await screen.findByText(/still here, unsaved/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /keep mine/i })).toBeInTheDocument();
  });

  /// Keeping your version writes it, and says so on the wire: the overwrite is
  /// forced only because a person asked for it.
  it("forces the write only when the user chooses to keep their version", async () => {
    patchSpy.mockRejectedValue(new ApiErrorResponse(409, { code: "conflict", message: "stale" }));

    render(() => (
      <NoteEditor
        initialSnapshot={makeSnapshot("Hello")}
        structure={null}
        onConflictReload={vi.fn()}
        onConflictKeepMine
      />
    ));

    typeInEditor(" world");
    await vi.advanceTimersByTimeAsync(1500);
    await waitFor(() => expect(patchSpy).toHaveBeenCalled());
    // The save that conflicted did not force anything.
    expect((patchSpy.mock.calls[0][1] as PatchBodyInput).force).toBeUndefined();

    patchSpy.mockResolvedValue(makeSnapshot("Hello world"));
    fireEvent.click(screen.getByRole("button", { name: /keep mine/i }));

    await waitFor(() => expect(patchSpy).toHaveBeenCalledTimes(2));
    expect((patchSpy.mock.calls[1][1] as PatchBodyInput).force).toBe(true);
  });

  /// And a forced write is never a default: an ordinary save must not carry it.
  it("never forces an ordinary save", async () => {
    patchSpy.mockResolvedValue(makeSnapshot("Hello world"));

    render(() => <NoteEditor initialSnapshot={makeSnapshot("Hello")} structure={null} />);

    typeInEditor(" world");
    await vi.advanceTimersByTimeAsync(1500);

    await waitFor(() => expect(patchSpy).toHaveBeenCalled());
    expect((patchSpy.mock.calls[0][1] as PatchBodyInput).force).toBeUndefined();
  });
  it("saves typing still in the debounce when the editor goes away", async () => {
    patchSpy.mockResolvedValue({
      noteId: NOTE_ID,
      snapshotId: "snap-next",
      opCount: 1,
      body: "Hello world",
    } satisfies DecryptedSnapshot);

    const { unmount } = render(() => (
      <NoteEditor initialSnapshot={makeSnapshot("Hello")} structure={null} />
    ));
    typeInEditor(" world");
    // ProseMirror reads typed DOM a moment later; stay inside the debounce.
    await vi.advanceTimersByTimeAsync(100);
    expect(patchSpy).not.toHaveBeenCalled();
    unmount();

    expect(patchSpy).toHaveBeenCalledTimes(1);
    expect((patchSpy.mock.calls[0]?.[1] as PatchBodyInput).body).toContain("world");
  });

  it("does not replace unsaved typing with a version from elsewhere", async () => {
    const [snapshot, setSnapshot] = createSignal(makeSnapshot("Hello"));
    render(() => <NoteEditor initialSnapshot={snapshot()} structure={null} />);

    typeInEditor(" mine");
    await vi.advanceTimersByTimeAsync(100);
    setSnapshot({ noteId: NOTE_ID, snapshotId: "snap-theirs", opCount: 1, body: "Theirs" });

    await waitFor(() => expect(screen.getByText(/changed somewhere else/i)).toBeInTheDocument());
    const surface = screen.getByTestId("note-editor-surface");
    expect(surface.textContent).toContain("mine");
    expect(surface.textContent).not.toContain("Theirs");
    // The debounced save was dropped, not sent over the newer version.
    await vi.advanceTimersByTimeAsync(1500);
    expect(patchSpy).not.toHaveBeenCalled();
  });

  it("takes a version from elsewhere in place when nothing is unsaved", async () => {
    const onSavedStateChange = vi.fn();
    const [snapshot, setSnapshot] = createSignal(makeSnapshot("Hello"));
    render(() => (
      <NoteEditor
        initialSnapshot={snapshot()}
        structure={null}
        onSavedStateChange={onSavedStateChange}
      />
    ));

    setSnapshot({ noteId: NOTE_ID, snapshotId: "snap-theirs", opCount: 1, body: "Theirs" });

    await waitFor(() =>
      expect(screen.getByTestId("note-editor-surface").textContent).toContain("Theirs"),
    );
    // Replacing the page is not typing: it never reads as unsaved.
    expect(onSavedStateChange).not.toHaveBeenCalledWith(false);
    await vi.advanceTimersByTimeAsync(1500);
    expect(patchSpy).not.toHaveBeenCalled();
  });
});
