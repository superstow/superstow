/**
 * Integration test for the editor + save flow. Drives the surface by
 * intercepting `transport.notes.patchBody` and reading back the plaintext it
 * would seal, then exercising debounce/⌘S/conflict via the ProseMirror
 * contenteditable. (The seal itself is covered by the transport's round-trip
 * seam test; here we only assert the editor hands over the right plaintext.)
 */

import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { createSignal, type JSX, Show } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NoteEditor, SAVE_STALL_MS } from "@/components/notes/NoteEditor";
import { NetworkError } from "@/lib/api/client";
import { ApiErrorResponse } from "@/lib/api/errors";
import { EnvelopeError } from "@/lib/crypto";
import { forgetUnsavedEdits, unsavedEdit } from "@/lib/notes/unsaved-edits";
import { beginSession, sessionStore } from "@/lib/session";
import { useSessionNav } from "@/lib/session-nav";
import { type DecryptedSnapshot, type PatchBodyInput, transport } from "@/lib/transport";
import { renderRouted } from "../../../support/router";
import { unlockForTest } from "../../../support/unlock";
import { installLockQueue } from "../../../support/web-locks";

const NOTE_ID = "note-test";
const INITIAL_SNAPSHOT_ID = "snap-initial";

function makeSnapshot(body = ""): DecryptedSnapshot {
  return { noteId: NOTE_ID, snapshotId: INITIAL_SNAPSHOT_ID, opCount: 0, body };
}

/// Let promise chains run out without moving the clock.
async function settle() {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

/// A save that waits for the test to answer it.
type Held = { input: PatchBodyInput; resolve: () => void };

function holdSaves(spy: { mockImplementation: (fn: unknown) => unknown }): Held[] {
  const held: Held[] = [];
  spy.mockImplementation(
    (_id: string, input: PatchBodyInput): Promise<DecryptedSnapshot> =>
      new Promise((resolve) => {
        held.push({
          input,
          resolve: () =>
            resolve({
              noteId: NOTE_ID,
              snapshotId: `snap-${held.length}`,
              opCount: input.opCount,
              body: input.body,
            }),
        });
      }),
  );
  return held;
}

/** What fetch's failure to reach the server becomes. */
const networkError = () => new NetworkError("/notes", new TypeError("Failed to fetch"));

/** Whether the browser would ask before the page is left. */
function asksBeforeLeaving(): boolean {
  const leave = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(leave);
  return leave.defaultPrevented;
}

/** The page is gone, with what it held in memory, and a new one opens: nothing
 *  of the old one was closed, and its saves are never answered. */
function reloadPage() {
  document.body.replaceChildren();
  forgetUnsavedEdits();
  installLockQueue();
}

/** The unsaved text kept on the device for the note, newest first. */
const keptHere = async () => (await transport.noteDrafts.list(NOTE_ID)).map((d) => d.body);

/** Render `children` under a router and hand back the session nav. */
function renderWithNav(children: () => JSX.Element) {
  let nav!: ReturnType<typeof useSessionNav>;
  renderRouted(() => {
    nav = useSessionNav();
    return children();
  }, "/notes/note-test");
  return nav;
}

describe("NoteEditor", () => {
  // biome-ignore lint/suspicious/noExplicitAny: vi.SpyInstance generic gymnastics
  let patchSpy: any;

  beforeEach(async () => {
    await unlockForTest();
    vi.useFakeTimers();
    patchSpy = vi.spyOn(transport.notes, "patchBody");
  });

  afterEach(async () => {
    // A save left unanswered keeps its closed editor registered for Lock vault
    // until the stall gives up on it; run that out so no test inherits one.
    await vi.advanceTimersByTimeAsync(SAVE_STALL_MS);
    vi.useRealTimers();
    vi.restoreAllMocks();
    forgetUnsavedEdits();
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

    render(() => <NoteEditor initialSnapshot={makeSnapshot("Hello")} />);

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

  it("changes only the paragraph typed into, keeping the rest of the note as written", async () => {
    patchSpy.mockImplementation(
      async (_id: string, input: PatchBodyInput): Promise<DecryptedSnapshot> => ({
        noteId: NOTE_ID,
        snapshotId: "snap-new",
        opCount: input.opCount,
        body: input.body,
      }),
    );
    const body =
      "Setext title\n============\n\n_em_ and __strong__\n\n1) one\n2) two\n\nType here.\n\nSee [x][ref].\n\n[ref]: https://example.com\n";
    render(() => <NoteEditor initialSnapshot={makeSnapshot(body)} />);

    const surface = screen.getByTestId("note-editor-surface");
    const para = [...surface.querySelectorAll("p")].find((p) => p.textContent === "Type here.");
    const text = para?.firstChild;
    if (!(text instanceof Text)) throw new Error("paragraph text not found");
    // A keystroke: the browser changes the DOM, and the view reads it back.
    text.data = "Type here now.";
    await vi.advanceTimersByTimeAsync(1500);
    await waitFor(() => expect(patchSpy).toHaveBeenCalledTimes(1));

    const saved = (patchSpy.mock.calls[0][1] as PatchBodyInput).body;
    expect(saved).toBe(body.replace("Type here.", "Type here now."));
  });

  it("collapses rapid keystrokes into a single PATCH", async () => {
    patchSpy.mockResolvedValue({
      noteId: NOTE_ID,
      snapshotId: "snap-next",
      opCount: 1,
      body: "a",
    } satisfies DecryptedSnapshot);

    render(() => <NoteEditor initialSnapshot={makeSnapshot("a")} />);

    typeInEditor("b");
    typeInEditor("c");
    typeInEditor("d");
    await vi.advanceTimersByTimeAsync(1500);
    await waitFor(() => expect(patchSpy).toHaveBeenCalledTimes(1));
  });

  it.each([
    {
      why: "the note was deleted",
      error: new ApiErrorResponse(404, { code: "not_found", message: "gone" }),
      notice: "editor-gone",
      status: "Not saved: note deleted",
      says: undefined,
    },
    {
      why: "there is no room left",
      error: new ApiErrorResponse(402, { code: "quota_exceeded", message: "Call 555 0100" }),
      notice: "editor-full",
      status: "Not saved: out of room",
      says: "Your storage is full",
    },
  ])("says so, rather than a bare failure, when a save is refused because $why", async ({
    error,
    notice,
    status,
    says,
  }) => {
    patchSpy.mockRejectedValue(error);

    // The full notice links to the plan, so it needs a router.
    renderRouted(() => <NoteEditor initialSnapshot={makeSnapshot("Hello")} />, "/notes/note-test");

    typeInEditor(" world");
    await vi.advanceTimersByTimeAsync(1500);
    await waitFor(() => expect(screen.getByTestId(notice)).toBeInTheDocument());
    if (says) expect(screen.getByTestId(notice)).toHaveTextContent(says);
    expect(screen.getByTestId(notice)).not.toHaveTextContent(error.message);
    expect(screen.getByText(status)).toBeInTheDocument();
    expect(screen.queryByText("Save failed")).toBeNull();
  });

  const unfinished =
    'A disconnect did not finish, so the bridge "laptop" (ABCDE-FGHIJ) may still be connected. Disconnect it again in Settings, Agents.';
  it.each([
    {
      refusal: "this app's own words",
      error: new ApiErrorResponse(400, { code: "invalid_input", message: unfinished }, true),
      why: unfinished,
    },
    {
      refusal: "the account's limit for the day",
      error: new ApiErrorResponse(429, {
        code: "rate_limited",
        message: "too much today",
        details: { limit: "daily_writes", retry_after_secs: 7200 },
      }),
      why: "Try again in about 2 hours.",
    },
  ])("says why a save was refused when the refusal tells the person what to do: $refusal", async ({
    error,
    why,
  }) => {
    patchSpy.mockRejectedValue(error);

    render(() => <NoteEditor initialSnapshot={makeSnapshot("Hello")} />);

    typeInEditor(" world");
    await vi.advanceTimersByTimeAsync(1500);
    await waitFor(() => expect(screen.getByTestId("editor-refused")).toHaveTextContent(why));
    expect(screen.getByText("Save failed")).toBeInTheDocument();
  });

  /// The server's own words never show in the app's chrome: it can send any.
  it("shows no reason a server gave, even as invalid input", async () => {
    patchSpy.mockRejectedValue(
      new ApiErrorResponse(400, {
        code: "invalid_input",
        message: "the note is sealed under the wrong key for its level",
      }),
    );

    render(() => <NoteEditor initialSnapshot={makeSnapshot("Hello")} />);

    typeInEditor(" world");
    await vi.advanceTimersByTimeAsync(1500);
    await waitFor(() => expect(screen.getByText("Save failed")).toBeInTheDocument());
    expect(screen.queryByTestId("editor-refused")).toBeNull();
    expect(screen.queryByText(/wrong key/)).toBeNull();
  });

  it("shows no reason for a save that failed with none to give", async () => {
    patchSpy.mockRejectedValue(
      new ApiErrorResponse(500, { code: "server_error", message: "boom" }),
    );

    render(() => <NoteEditor initialSnapshot={makeSnapshot("Hello")} />);

    typeInEditor(" world");
    await vi.advanceTimersByTimeAsync(1500);
    await waitFor(() => expect(screen.getByText("Save failed")).toBeInTheDocument());
    expect(screen.queryByTestId("editor-refused")).toBeNull();
  });

  it("calls onEncryptError when sealing fails", async () => {
    // The class the crypto layer really throws.
    patchSpy.mockRejectedValue(new EnvelopeError("malformed", "malformed"));
    const onEncryptError = vi.fn();

    render(() => (
      <NoteEditor initialSnapshot={makeSnapshot("Hello")} onEncryptError={onEncryptError} />
    ));

    typeInEditor(" world");
    await vi.advanceTimersByTimeAsync(1500);
    await waitFor(() => expect(onEncryptError).toHaveBeenCalledWith("malformed"));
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
      <NoteEditor initialSnapshot={makeSnapshot("Hello")} onConflictReload={onConflictReload} />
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

    render(() => <NoteEditor initialSnapshot={makeSnapshot("Hello")} onConflictReload={vi.fn()} />);

    typeInEditor(" world");
    await vi.advanceTimersByTimeAsync(1500);
    await waitFor(() => expect(patchSpy).toHaveBeenCalled());

    expect(await screen.findByText(/still here, unsaved/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /keep mine/i })).toBeInTheDocument();
  });

  /// Keeping your version saves it on top of the version the card was shown
  /// for: the head read when the save was refused, not the stale base again.
  it("keeps my version by saving on top of the head the card was shown for", async () => {
    patchSpy.mockRejectedValue(new ApiErrorResponse(409, { code: "conflict", message: "stale" }));
    const readSpy = vi.spyOn(transport.notes, "readBody").mockResolvedValue({
      noteId: NOTE_ID,
      snapshotId: "snap-theirs",
      opCount: 4,
      body: "Theirs",
    });

    render(() => <NoteEditor initialSnapshot={makeSnapshot("Hello")} onConflictReload={vi.fn()} />);

    typeInEditor(" world");
    await vi.advanceTimersByTimeAsync(1500);
    await screen.findByText(/still here, unsaved/i);
    // Not `opened`: the person never sees this version. Read to be overwritten.
    expect(readSpy).toHaveBeenCalledWith(NOTE_ID, { fresh: true, overwriting: true });

    patchSpy.mockResolvedValue({ ...makeSnapshot("Hello world"), snapshotId: "snap-mine" });
    fireEvent.click(screen.getByRole("button", { name: /keep mine/i }));

    await waitFor(() => expect(patchSpy).toHaveBeenCalledTimes(2));
    const input = patchSpy.mock.calls[1][1] as PatchBodyInput;
    expect(input.previousSnapshotId).toBe("snap-theirs");
    expect(input.opCount).toBe(5);
    expect(input.body).toContain("world");
    await waitFor(() => expect(screen.queryByText(/still here, unsaved/i)).toBeNull());
  });

  /// The card can also go up because a version from elsewhere replaced the note
  /// while the person was typing, with no save refused. Keep mine then saves on
  /// top of that version: the one the card was raised for.
  it("keeps my version over one that replaced the note while I typed", async () => {
    patchSpy.mockImplementation(
      async (_id: string, input: PatchBodyInput): Promise<DecryptedSnapshot> => ({
        noteId: NOTE_ID,
        snapshotId: "snap-mine",
        opCount: input.opCount,
        body: input.body,
      }),
    );
    const [snapshot, setSnapshot] = createSignal(makeSnapshot("Hello"));
    render(() => <NoteEditor initialSnapshot={snapshot()} onConflictReload={vi.fn()} />);
    typeInEditor(" mine");
    await vi.advanceTimersByTimeAsync(100);
    setSnapshot({ noteId: NOTE_ID, snapshotId: "snap-theirs", opCount: 1, body: "Theirs" });
    await screen.findByText(/still here, unsaved/i);

    fireEvent.click(screen.getByRole("button", { name: /keep mine/i }));
    await waitFor(() => expect(patchSpy).toHaveBeenCalledTimes(1));
    const input = patchSpy.mock.calls[0][1] as PatchBodyInput;
    expect(input.previousSnapshotId).toBe("snap-theirs");
    expect(input.body).toContain("mine");
  });

  /// Typing after the click, while their version is still being read, is part of
  /// what Keep mine saves.
  it("saves the typing done while their version is read", async () => {
    patchSpy.mockRejectedValueOnce(
      new ApiErrorResponse(409, { code: "conflict", message: "stale" }),
    );
    patchSpy.mockImplementation(
      async (_id: string, input: PatchBodyInput): Promise<DecryptedSnapshot> => ({
        noteId: NOTE_ID,
        snapshotId: "snap-mine",
        opCount: input.opCount,
        body: input.body,
      }),
    );
    let answer!: (v: DecryptedSnapshot) => void;
    vi.spyOn(transport.notes, "readBody").mockReturnValue(
      new Promise((r) => {
        answer = r;
      }),
    );
    render(() => <NoteEditor initialSnapshot={makeSnapshot("Hello")} onConflictReload={vi.fn()} />);
    typeInEditor(" mine");
    await vi.advanceTimersByTimeAsync(1500);
    await screen.findByText(/still here, unsaved/i);
    fireEvent.click(screen.getByRole("button", { name: /keep mine/i }));
    await vi.advanceTimersByTimeAsync(10);
    typeInEditor(" more");
    await vi.advanceTimersByTimeAsync(200);
    answer({ noteId: NOTE_ID, snapshotId: "snap-theirs", opCount: 1, body: "Theirs" });
    await vi.advanceTimersByTimeAsync(3000);

    const bodies = patchSpy.mock.calls.map((c: [string, PatchBodyInput]) => c[1].body);
    expect(bodies.at(-1)).toContain("more");
  });

  /// With their version unread there is nothing to save on top of, so Keep mine
  /// sends nothing rather than guessing at a base. The card stays, says why, and
  /// Keep mine reads their version again.
  it("keeps the card on Keep mine when their version could not be read, and tries again", async () => {
    patchSpy.mockRejectedValueOnce(
      new ApiErrorResponse(409, { code: "conflict", message: "stale" }),
    );
    patchSpy.mockResolvedValue({
      noteId: NOTE_ID,
      snapshotId: "snap-mine",
      opCount: 9,
      body: "Hello world",
    } satisfies DecryptedSnapshot);
    const readSpy = vi.spyOn(transport.notes, "readBody").mockRejectedValue(new Error("offline"));

    render(() => <NoteEditor initialSnapshot={makeSnapshot("Hello")} onConflictReload={vi.fn()} />);

    typeInEditor(" world");
    await vi.advanceTimersByTimeAsync(1500);
    await screen.findByText(/still here, unsaved/i);
    fireEvent.click(screen.getByRole("button", { name: /keep mine/i }));
    await settle();

    expect(patchSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/still here, unsaved/i)).toBeInTheDocument();
    expect(screen.getByText(/their version could not be loaded/i)).toBeInTheDocument();
    expect(screen.queryByText(/save failed/i)).toBeNull();

    readSpy.mockResolvedValue({
      noteId: NOTE_ID,
      snapshotId: "snap-theirs",
      opCount: 8,
      body: "Theirs",
    } satisfies DecryptedSnapshot);
    fireEvent.click(screen.getByRole("button", { name: /keep mine/i }));
    await settle();

    // Read again, but not saved over: it may be newer than the card.
    expect(readSpy).toHaveBeenLastCalledWith(NOTE_ID, { fresh: true, overwriting: true });
    expect(patchSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/still here, unsaved/i)).toBeInTheDocument();
    expect(screen.getByText(/choose again/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /keep mine/i }));
    await settle();
    expect(patchSpy).toHaveBeenCalledTimes(2);
    expect(patchSpy.mock.calls[1]?.[1]).toMatchObject({
      previousSnapshotId: "snap-theirs",
      opCount: 9,
    });
    expect(screen.queryByText(/still here, unsaved/i)).toBeNull();
  });

  it("keeps the typing for reopening when closed after their version could not be read", async () => {
    patchSpy.mockRejectedValue(new ApiErrorResponse(409, { code: "conflict", message: "stale" }));
    vi.spyOn(transport.notes, "readBody").mockRejectedValue(new Error("offline"));
    const { unmount } = render(() => (
      <NoteEditor initialSnapshot={makeSnapshot("Hello")} onConflictReload={vi.fn()} />
    ));
    typeInEditor(" world");
    await vi.advanceTimersByTimeAsync(1500);
    await screen.findByText(/still here, unsaved/i);
    fireEvent.click(screen.getByRole("button", { name: /keep mine/i }));
    await settle();

    unmount();
    await settle();
    expect(unsavedEdit(NOTE_ID)?.markdown).toContain("world");
  });

  it("offers no Keep mine when the note's sharing changed, and says what to do", async () => {
    patchSpy.mockRejectedValue(
      new ApiErrorResponse(409, {
        code: "conflict",
        message: "moved",
        details: { sharing_changed: true },
      }),
    );
    const readSpy = vi.spyOn(transport.notes, "readBody");
    render(() => <NoteEditor initialSnapshot={makeSnapshot("Hello")} onConflictReload={vi.fn()} />);
    typeInEditor(" world");
    await vi.advanceTimersByTimeAsync(1500);
    await screen.findByText(/still here, unsaved/i);

    expect(screen.getByText(/sharing changed somewhere else/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /keep mine/i })).toBeNull();
    expect(screen.getByRole("button", { name: /discard mine/i })).toBeInTheDocument();
    expect(readSpy).not.toHaveBeenCalled();
  });

  it("keeps my typing and the sharing card when a newer version reaches the page", async () => {
    patchSpy.mockRejectedValue(
      new ApiErrorResponse(409, {
        code: "conflict",
        message: "moved",
        details: { sharing_changed: true },
      }),
    );
    const [snapshot, setSnapshot] = createSignal(makeSnapshot("Hello"));
    render(() => <NoteEditor initialSnapshot={snapshot()} onConflictReload={vi.fn()} />);
    typeInEditor(" world");
    await vi.advanceTimersByTimeAsync(1500);
    await screen.findByText(/sharing changed somewhere else/i);
    setSnapshot({ noteId: NOTE_ID, snapshotId: "snap-theirs", opCount: 1, body: "Theirs" });
    await vi.advanceTimersByTimeAsync(10);

    expect(screen.getByTestId("note-editor-surface").textContent).toContain("world");
    expect(screen.getByText(/sharing changed somewhere else/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /keep mine/i })).toBeNull();
  });

  it("saves typing still in the debounce when the editor goes away", async () => {
    patchSpy.mockResolvedValue({
      noteId: NOTE_ID,
      snapshotId: "snap-next",
      opCount: 1,
      body: "Hello world",
    } satisfies DecryptedSnapshot);

    const { unmount } = render(() => <NoteEditor initialSnapshot={makeSnapshot("Hello")} />);
    typeInEditor(" world");
    // ProseMirror reads typed DOM a moment later; stay inside the debounce.
    await vi.advanceTimersByTimeAsync(100);
    expect(patchSpy).not.toHaveBeenCalled();
    unmount();

    expect(patchSpy).toHaveBeenCalledTimes(1);
    expect((patchSpy.mock.calls[0]?.[1] as PatchBodyInput).body).toContain("world");
  });

  /// A second save sent while the first is on the wire would carry the same
  /// base and be refused by the server as a conflict with this editor's own
  /// save. Saves queue instead, and the follow-up builds on the first's result.
  it("waits for a save in flight and sends the next against its snapshot", async () => {
    let head = INITIAL_SNAPSHOT_ID;
    let n = 0;
    const releases: Array<() => void> = [];
    patchSpy.mockImplementation(
      (_id: string, input: PatchBodyInput): Promise<DecryptedSnapshot> =>
        new Promise((resolve, reject) => {
          if (input.previousSnapshotId !== head) {
            reject(new ApiErrorResponse(409, { code: "conflict", message: "stale" }));
            return;
          }
          n += 1;
          head = `snap-${n}`;
          const snap = {
            noteId: NOTE_ID,
            snapshotId: head,
            opCount: input.opCount,
            body: input.body,
          };
          releases.push(() => resolve(snap));
        }),
    );

    const allSaved = vi.fn();
    render(() => (
      <NoteEditor initialSnapshot={makeSnapshot("Hello")} onSavedStateChange={allSaved} />
    ));

    typeInEditor(" FIRST");
    allSaved.mockClear();
    await vi.advanceTimersByTimeAsync(1500);
    typeInEditor(" SECOND");
    await vi.advanceTimersByTimeAsync(1500);
    expect(patchSpy).toHaveBeenCalledTimes(1);

    releases[0]?.();
    await vi.advanceTimersByTimeAsync(0);
    await waitFor(() => expect(patchSpy).toHaveBeenCalledTimes(2));
    const second = patchSpy.mock.calls[1]?.[1] as PatchBodyInput;
    expect(second.previousSnapshotId).toBe("snap-1");
    expect(second.opCount).toBe(2);
    expect(second.body).toContain("SECOND");
    // The first save landing is not "saved": the second is still out.
    expect(allSaved).not.toHaveBeenCalledWith(true);

    releases[1]?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(screen.queryByText(/changed somewhere else/i)).toBeNull();
    expect(allSaved).toHaveBeenLastCalledWith(true);
  });

  /// The save sent on the way out has no editor left to show its failure in.
  /// The text is kept, and returning to the note says so and offers it back.
  it("keeps an edit whose save failed after leaving, and offers it back on return", async () => {
    patchSpy.mockRejectedValue(new ApiErrorResponse(409, { code: "conflict", message: "moved" }));

    const first = render(() => <NoteEditor initialSnapshot={makeSnapshot("Hello")} />);
    typeInEditor(" lost words");
    await vi.advanceTimersByTimeAsync(200);
    first.unmount();
    await vi.advanceTimersByTimeAsync(0);
    expect(patchSpy).toHaveBeenCalledTimes(1);

    render(() => <NoteEditor initialSnapshot={makeSnapshot("Hello")} />);
    await settle();
    expect(screen.getByTestId("editor-unsaved-on-leave")).toHaveTextContent(/not saved/i);
    // Its sealed copy on the device is the same text, so it is offered once.
    expect(screen.queryByTestId("editor-draft")).toBeNull();
    const surface = screen.getByTestId("note-editor-surface");
    expect(surface.textContent).not.toContain("lost words");

    fireEvent.click(screen.getByRole("button", { name: /put it back/i }));
    expect(surface.textContent).toContain("lost words");
    expect(screen.queryByTestId("editor-unsaved-on-leave")).toBeNull();
    await settle();
    expect(screen.queryByTestId("editor-draft")).toBeNull();
    expect(await keptHere()).toHaveLength(1);
  });

  /// The transport decides whether text typed on that head may be shared now, so
  /// every save of it names the head, and so does the edit kept if it fails again.
  it("an edit put back names the head it was typed on", async () => {
    patchSpy.mockRejectedValue(new ApiErrorResponse(409, { code: "conflict", message: "moved" }));
    const first = render(() => <NoteEditor initialSnapshot={makeSnapshot("Hello")} />);
    typeInEditor(" lost words");
    await vi.advanceTimersByTimeAsync(200);
    first.unmount();
    await vi.advanceTimersByTimeAsync(0);
    const typedOn = unsavedEdit(NOTE_ID)?.baseSnapshotId;
    expect(typedOn).toBeDefined();
    patchSpy.mockClear();
    patchSpy.mockRejectedValue(
      new ApiErrorResponse(409, { code: "invalid_input", message: "not saved" }, true),
    );

    const newer = { ...makeSnapshot("Hello"), snapshotId: "snap-newer" };
    const second = render(() => <NoteEditor initialSnapshot={newer} />);
    fireEvent.click(screen.getByRole("button", { name: /put it back/i }));
    await vi.advanceTimersByTimeAsync(1500);

    const sent = patchSpy.mock.calls[0]?.[1] as PatchBodyInput;
    expect(sent).toMatchObject({ previousSnapshotId: "snap-newer", typedOn });
    second.unmount();
    await vi.advanceTimersByTimeAsync(0);
    expect(unsavedEdit(NOTE_ID)?.baseSnapshotId).toBe(typedOn);
  });

  /// Locking drops the key, after which nothing typed can be sealed. Typing
  /// still in the debounce goes out first.
  it("sends a pending save before Lock vault drops the key", async () => {
    patchSpy.mockImplementation(
      async (_id: string, input: PatchBodyInput): Promise<DecryptedSnapshot> => ({
        noteId: NOTE_ID,
        snapshotId: "snap-next",
        opCount: input.opCount,
        body: input.body,
      }),
    );
    const lockSpy = vi.spyOn(transport, "lock");
    const nav = renderWithNav(() => <NoteEditor initialSnapshot={makeSnapshot("Hello")} />);

    typeInEditor(" before lock");
    await vi.advanceTimersByTimeAsync(200);
    nav.lockVault();
    await settle();

    expect(patchSpy).toHaveBeenCalledTimes(1);
    expect((patchSpy.mock.calls[0]?.[1] as PatchBodyInput).body).toContain("before lock");
    expect(lockSpy).toHaveBeenCalled();
    expect(patchSpy.mock.invocationCallOrder[0]).toBeLessThan(
      lockSpy.mock.invocationCallOrder[0] ?? 0,
    );
  });

  /// Locking waits for the save, not just for it to be sent: the key it is
  /// sealed under must outlive the request.
  it("holds Lock vault until the save in flight returns", async () => {
    const held = holdSaves(patchSpy);
    const lockSpy = vi.spyOn(transport, "lock");
    const nav = renderWithNav(() => <NoteEditor initialSnapshot={makeSnapshot("Hello")} />);

    typeInEditor(" held");
    await vi.advanceTimersByTimeAsync(200);
    nav.lockVault();
    await vi.advanceTimersByTimeAsync(1000);
    expect(held).toHaveLength(1);
    expect(lockSpy).not.toHaveBeenCalled();

    held[0]?.resolve();
    await settle();
    expect(lockSpy).toHaveBeenCalledTimes(1);
  });

  it("locks anyway once a save has gone 5 seconds unanswered", async () => {
    patchSpy.mockImplementation(() => new Promise<DecryptedSnapshot>(() => {}));
    const lockSpy = vi.spyOn(transport, "lock");
    const nav = renderWithNav(() => <NoteEditor initialSnapshot={makeSnapshot("Hello")} />);

    typeInEditor(" stuck");
    await vi.advanceTimersByTimeAsync(200);
    nav.lockVault();
    await vi.advanceTimersByTimeAsync(4999);
    expect(lockSpy).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(lockSpy).toHaveBeenCalledTimes(1);
  });

  /// Leaving a note while its save is out queues the last typing behind it in
  /// an editor that is gone. Lock still has to wait for that one.
  it("holds Lock vault for a save queued in an editor already closed", async () => {
    const held = holdSaves(patchSpy);
    const lockSpy = vi.spyOn(transport, "lock");
    const [open, setOpen] = createSignal(true);
    const nav = renderWithNav(() => (
      <Show when={open()}>
        <NoteEditor initialSnapshot={makeSnapshot("Hello")} />
      </Show>
    ));

    typeInEditor(" first");
    await vi.advanceTimersByTimeAsync(1500);
    expect(held).toHaveLength(1);
    typeInEditor(" second");
    await settle(); // the editor reads typing from the DOM a tick later
    setOpen(false);
    nav.lockVault();
    await settle();
    expect(lockSpy).not.toHaveBeenCalled();

    held[0]?.resolve();
    await settle();
    expect(held).toHaveLength(2);
    expect(held[1]?.input.body).toContain("second");
    expect(held[1]?.input.previousSnapshotId).toBe("snap-1");
    expect(lockSpy).not.toHaveBeenCalled();

    held[1]?.resolve();
    await settle();
    expect(lockSpy).toHaveBeenCalledTimes(1);
  });

  /// A save that never answers must not hold the text hostage: once it is
  /// given up on, the closed editor keeps the text like any other failure.
  it("keeps the text when the save sent on leaving never answers", async () => {
    patchSpy.mockImplementation(() => new Promise<DecryptedSnapshot>(() => {}));
    const first = render(() => <NoteEditor initialSnapshot={makeSnapshot("Hello")} />);
    typeInEditor(" on a dead link");
    await vi.advanceTimersByTimeAsync(200);
    first.unmount();
    await vi.advanceTimersByTimeAsync(SAVE_STALL_MS - 1);
    expect(unsavedEdit(NOTE_ID)).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(unsavedEdit(NOTE_ID)?.markdown).toContain("on a dead link");
  });

  /// An open editor does not give up on a slow save: sending the next one
  /// beside it would carry the same base and conflict with its own save.
  it("keeps waiting on a slow save while open, then builds on it", async () => {
    const held = holdSaves(patchSpy);
    render(() => <NoteEditor initialSnapshot={makeSnapshot("Hello")} />);

    typeInEditor(" slow");
    await vi.advanceTimersByTimeAsync(1500);
    await vi.advanceTimersByTimeAsync(SAVE_STALL_MS + 10_000);
    typeInEditor(" next");
    await vi.advanceTimersByTimeAsync(1500);
    expect(held).toHaveLength(1);

    held[0]?.resolve();
    await settle();
    expect(held).toHaveLength(2);
    expect(held[1]?.input.previousSnapshotId).toBe("snap-1");
    expect(screen.queryByText(/changed somewhere else/i)).toBeNull();
  });

  it("says a save is taking a long time, without sending a second one beside it", async () => {
    const held = holdSaves(patchSpy);
    render(() => <NoteEditor initialSnapshot={makeSnapshot("Hello")} />);

    typeInEditor(" slow");
    await vi.advanceTimersByTimeAsync(1500);
    await vi.advanceTimersByTimeAsync(SAVE_STALL_MS - 1);
    expect(screen.queryByTestId("editor-stalled")).toBeNull();
    expect(screen.getByText("Saving…")).toBeInTheDocument();

    await vi.advanceTimersByTimeAsync(1);
    expect(screen.getByTestId("editor-stalled")).toBeInTheDocument();
    expect(screen.getByText("Still saving")).toBeInTheDocument();
    await vi.advanceTimersByTimeAsync(SAVE_STALL_MS * 3);
    expect(held).toHaveLength(1);

    // It lands after all: nothing is left to warn about.
    held[0]?.resolve();
    await settle();
    expect(screen.queryByTestId("editor-stalled")).toBeNull();
    expect(held).toHaveLength(1);
  });

  it("sends the text again when the person retries a stalled save", async () => {
    const held = holdSaves(patchSpy);
    render(() => <NoteEditor initialSnapshot={makeSnapshot("Hello")} />);
    typeInEditor(" slow");
    await vi.advanceTimersByTimeAsync(1500);
    await vi.advanceTimersByTimeAsync(SAVE_STALL_MS);

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await settle();

    expect(held).toHaveLength(2);
    expect(held[1]?.input.body).toContain("slow");
    expect(held[1]?.input.previousSnapshotId).toBe(INITIAL_SNAPSHOT_ID);
    expect(screen.queryByTestId("editor-stalled")).toBeNull();
    held[1]?.resolve();
    await settle();
    expect(screen.getByText(/^Saved/)).toBeInTheDocument();
    // The first one's late answer changes nothing.
    held[0]?.resolve();
    await settle();
    expect(screen.queryByText(/changed somewhere else/i)).toBeNull();
  });

  /// Closing the editor on a save already stalled keeps the text at once.
  it("keeps the text at once when closed on a save already stalled", async () => {
    patchSpy.mockImplementation(() => new Promise<DecryptedSnapshot>(() => {}));
    const first = render(() => <NoteEditor initialSnapshot={makeSnapshot("Hello")} />);
    typeInEditor(" stalled");
    await vi.advanceTimersByTimeAsync(1500);
    await vi.advanceTimersByTimeAsync(SAVE_STALL_MS);
    expect(unsavedEdit(NOTE_ID)).toBeUndefined();
    first.unmount();
    await settle();
    expect(unsavedEdit(NOTE_ID)?.markdown).toContain("stalled");
  });

  /// Kept text is plaintext. Locking drops it with the key, so unlocking
  /// again, even as the same account, offers nothing back.
  it("offers no kept text after Lock vault and unlock", async () => {
    beginSession("bearer-a", "account-a");
    patchSpy.mockRejectedValue(new ApiErrorResponse(409, { code: "conflict", message: "moved" }));
    const [open, setOpen] = createSignal(true);
    const nav = renderWithNav(() => (
      <Show when={open()}>
        <NoteEditor initialSnapshot={makeSnapshot("Hello")} />
      </Show>
    ));
    typeInEditor(" kept words");
    await settle();
    setOpen(false);
    await settle();
    setOpen(true);
    expect(screen.getByTestId("editor-unsaved-on-leave")).toBeInTheDocument();

    setOpen(false);
    nav.lockVault();
    await settle();
    beginSession("bearer-a2", "account-a");
    setOpen(true);
    expect(screen.queryByTestId("editor-unsaved-on-leave")).toBeNull();
    sessionStore.signOut();
  });

  /// "Discard mine" means the typing is thrown away, including any queued
  /// behind the save that conflicted. The reload that follows closes the
  /// editor, which must not send it or keep it.
  it("sends nothing and keeps nothing after Discard mine", async () => {
    let rejectFirst!: (err: unknown) => void;
    patchSpy.mockImplementationOnce(
      () =>
        new Promise<DecryptedSnapshot>((_, reject) => {
          rejectFirst = reject;
        }),
    );
    patchSpy.mockRejectedValue(new ApiErrorResponse(409, { code: "conflict", message: "moved" }));
    const [open, setOpen] = createSignal(true);
    render(() => (
      <Show when={open()}>
        <NoteEditor
          initialSnapshot={makeSnapshot("Hello")}
          onConflictReload={() => setOpen(false)}
        />
      </Show>
    ));

    typeInEditor(" mine");
    await vi.advanceTimersByTimeAsync(1500);
    typeInEditor(" queued");
    await vi.advanceTimersByTimeAsync(1500);
    rejectFirst(new ApiErrorResponse(409, { code: "conflict", message: "moved" }));
    await vi.advanceTimersByTimeAsync(0);

    fireEvent.click(screen.getByRole("button", { name: /discard mine/i }));
    await vi.advanceTimersByTimeAsync(0);
    expect(patchSpy).toHaveBeenCalledTimes(1);
    expect(unsavedEdit(NOTE_ID)).toBeUndefined();
  });

  /// Putting kept text back saves it over the current head. When the note was
  /// saved since, the card says that is what it will do.
  it("warns that putting kept text back replaces a newer version", async () => {
    patchSpy.mockRejectedValue(new ApiErrorResponse(409, { code: "conflict", message: "moved" }));
    const first = render(() => <NoteEditor initialSnapshot={makeSnapshot("Hello")} />);
    typeInEditor(" lost words");
    await vi.advanceTimersByTimeAsync(200);
    first.unmount();
    await vi.advanceTimersByTimeAsync(0);
    expect(unsavedEdit(NOTE_ID)?.baseSnapshotId).toBe(INITIAL_SNAPSHOT_ID);

    const same = render(() => <NoteEditor initialSnapshot={makeSnapshot("Hello")} />);
    expect(screen.getByTestId("editor-unsaved-on-leave")).not.toHaveTextContent(/saved since/i);
    same.unmount();

    render(() => (
      <NoteEditor initialSnapshot={{ ...makeSnapshot("Theirs"), snapshotId: "snap-theirs" }} />
    ));
    expect(screen.getByTestId("editor-unsaved-on-leave")).toHaveTextContent(
      /saved since, so putting yours back replaces the newer version/i,
    );
  });

  it("does not replace unsaved typing with a version from elsewhere", async () => {
    const [snapshot, setSnapshot] = createSignal(makeSnapshot("Hello"));
    render(() => <NoteEditor initialSnapshot={snapshot()} />);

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
      <NoteEditor initialSnapshot={snapshot()} onSavedStateChange={onSavedStateChange} />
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

  /// A save that failed for no named reason leaves the typing unsaved, so a
  /// version arriving from elsewhere raises the card instead of replacing it.
  it.each([
    ["a network error", new TypeError("Failed to fetch")],
    ["a sealing error", new EnvelopeError("malformed", "malformed")],
  ])("keeps the typing when a new head follows a save that failed with %s", async (_, err) => {
    patchSpy.mockRejectedValue(err);
    const [snapshot, setSnapshot] = createSignal(makeSnapshot("Hello"));
    render(() => <NoteEditor initialSnapshot={snapshot()} onConflictReload={vi.fn()} />);
    typeInEditor(" mine");
    await vi.advanceTimersByTimeAsync(1500);
    await waitFor(() => expect(patchSpy).toHaveBeenCalledTimes(1));
    await settle();

    setSnapshot({ noteId: NOTE_ID, snapshotId: "snap-theirs", opCount: 1, body: "Theirs" });
    await settle();

    const surface = screen.getByTestId("note-editor-surface");
    expect(surface.textContent).toContain("mine");
    expect(surface.textContent).not.toContain("Theirs");
    expect(screen.getByText(/still here, unsaved/i)).toBeInTheDocument();

    patchSpy.mockResolvedValue({ ...makeSnapshot("Hello mine"), snapshotId: "snap-mine" });
    fireEvent.click(screen.getByRole("button", { name: /keep mine/i }));
    await settle();
    const input = patchSpy.mock.calls.at(-1)?.[1] as PatchBodyInput;
    expect(input.previousSnapshotId).toBe("snap-theirs");
    expect(input.body).toContain("mine");
  });

  /// A version arriving while a save is on the wire waits for that save's
  /// answer. Refused, the card offers Keep mine for what is on the page, and
  /// the next keystroke builds on mine, never on theirs.
  it("keeps the page while a save is in flight, then Keep mine and typing stay mine", async () => {
    let refuse!: () => void;
    patchSpy.mockImplementationOnce(
      () =>
        new Promise<DecryptedSnapshot>((_, reject) => {
          refuse = () => reject(new ApiErrorResponse(409, { code: "conflict", message: "stale" }));
        }),
    );
    let n = 0;
    patchSpy.mockImplementation(
      async (_id: string, input: PatchBodyInput): Promise<DecryptedSnapshot> => {
        n += 1;
        return {
          noteId: NOTE_ID,
          snapshotId: `snap-mine-${n}`,
          opCount: input.opCount,
          body: input.body,
        };
      },
    );
    vi.spyOn(transport.notes, "readBody").mockResolvedValue({
      noteId: NOTE_ID,
      snapshotId: "snap-theirs",
      opCount: 1,
      body: "Theirs",
    });
    const [snapshot, setSnapshot] = createSignal(makeSnapshot("Hello"));
    render(() => (
      <NoteEditor
        initialSnapshot={snapshot()}
        onConflictReload={vi.fn()}
        onSaved={(s) => setSnapshot(s)}
      />
    ));
    typeInEditor(" mine");
    await vi.advanceTimersByTimeAsync(1500);
    expect(patchSpy).toHaveBeenCalledTimes(1);

    setSnapshot({ noteId: NOTE_ID, snapshotId: "snap-theirs", opCount: 1, body: "Theirs" });
    await settle();
    const surface = screen.getByTestId("note-editor-surface");
    expect(surface.textContent).toContain("mine");
    expect(surface.textContent).not.toContain("Theirs");

    refuse();
    await settle();
    expect(screen.getByText(/still here, unsaved/i)).toBeInTheDocument();
    expect(surface.textContent).toContain("mine");

    fireEvent.click(screen.getByRole("button", { name: /keep mine/i }));
    await settle();
    expect(patchSpy).toHaveBeenCalledTimes(2);
    expect(patchSpy.mock.calls[1]?.[1]).toMatchObject({ previousSnapshotId: "snap-theirs" });
    expect((patchSpy.mock.calls[1]?.[1] as PatchBodyInput).body).toContain("mine");
    expect(screen.queryByText(/still here, unsaved/i)).toBeNull();

    typeInEditor("!");
    await vi.advanceTimersByTimeAsync(1500);
    await settle();
    expect(patchSpy).toHaveBeenCalledTimes(3);
    const third = patchSpy.mock.calls[2]?.[1] as PatchBodyInput;
    expect(third.previousSnapshotId).toBe("snap-mine-1");
    expect(third.body).toContain("mine");
    expect(third.body).not.toContain("Theirs");
  });

  /// The usual stall, or drop, is a save that reached the server and lost only
  /// its answer. Sent again it is then refused, as a conflict with this editor's
  /// own text: the head holds what was sent, so that is a save, not a card.
  it.each([
    {
      lost: "stalled save",
      first: () => new Promise<DecryptedSnapshot>(() => {}),
      retry: async () => {
        await vi.advanceTimersByTimeAsync(SAVE_STALL_MS);
        fireEvent.click(screen.getByRole("button", { name: "Try again" }));
      },
    },
    {
      lost: "save whose connection dropped",
      first: () => Promise.reject(networkError()),
      retry: async () => {
        window.dispatchEvent(new Event("online"));
      },
    },
  ])("treats a retry refused by its own $lost as saved", async ({ first, retry }) => {
    let n = 0;
    patchSpy.mockImplementation((_id: string, input: PatchBodyInput) => {
      n += 1;
      if (n === 1) return first();
      if (input.previousSnapshotId === INITIAL_SNAPSHOT_ID) {
        return Promise.reject(new ApiErrorResponse(409, { code: "conflict", message: "stale" }));
      }
      return Promise.resolve({
        noteId: NOTE_ID,
        snapshotId: `snap-${n}`,
        opCount: input.opCount,
        body: input.body,
      });
    });
    let landed = "";
    vi.spyOn(transport.notes, "readBody").mockImplementation(async () => ({
      noteId: NOTE_ID,
      snapshotId: "snap-landed",
      opCount: 1,
      body: landed,
    }));
    render(() => <NoteEditor initialSnapshot={makeSnapshot("Hello")} />);
    typeInEditor(" slow");
    await vi.advanceTimersByTimeAsync(1500);
    landed = (patchSpy.mock.calls[0]?.[1] as PatchBodyInput).body;
    await retry();
    await settle();
    expect(patchSpy).toHaveBeenCalledTimes(2);
    expect(screen.queryByText(/changed somewhere else/i)).toBeNull();
    expect(screen.getByText(/^Saved/)).toBeInTheDocument();

    typeInEditor(" next");
    await vi.advanceTimersByTimeAsync(1500);
    await settle();
    expect(patchSpy.mock.calls[2]?.[1]).toMatchObject({
      previousSnapshotId: "snap-landed",
      opCount: 2,
    });
  });

  /// Typing during the stall makes the retry's text differ from what landed.
  /// The landed save is still this editor's own: the retry goes out on top.
  it("sends a retry on top of its own stalled save when typing followed it", async () => {
    let n = 0;
    patchSpy.mockImplementation((_id: string, input: PatchBodyInput) => {
      n += 1;
      if (n === 1) return new Promise<DecryptedSnapshot>(() => {});
      if (input.previousSnapshotId === INITIAL_SNAPSHOT_ID) {
        return Promise.reject(new ApiErrorResponse(409, { code: "conflict", message: "stale" }));
      }
      return Promise.resolve({
        noteId: NOTE_ID,
        snapshotId: `snap-${n}`,
        opCount: input.opCount,
        body: input.body,
      });
    });
    let landed = "";
    vi.spyOn(transport.notes, "readBody").mockImplementation(async () => ({
      noteId: NOTE_ID,
      snapshotId: "snap-landed",
      opCount: 1,
      body: landed,
    }));
    render(() => <NoteEditor initialSnapshot={makeSnapshot("Hello")} />);
    typeInEditor(" slow");
    await vi.advanceTimersByTimeAsync(1500);
    landed = (patchSpy.mock.calls[0]?.[1] as PatchBodyInput).body;
    await vi.advanceTimersByTimeAsync(SAVE_STALL_MS);
    typeInEditor(" more");
    await vi.advanceTimersByTimeAsync(100);

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await settle();
    expect(screen.queryByText(/changed somewhere else/i)).toBeNull();
    expect(patchSpy).toHaveBeenCalledTimes(3);
    const third = patchSpy.mock.calls[2]?.[1] as PatchBodyInput;
    expect(third.previousSnapshotId).toBe("snap-landed");
    expect(third.opCount).toBe(2);
    expect(third.body).toContain("more");
    expect(screen.getByText(/^Saved/)).toBeInTheDocument();
  });

  /// A retry refused by a head that is not its own text still shows the card.
  it("still shows the card when a retry is refused by someone else's version", async () => {
    let n = 0;
    patchSpy.mockImplementation(() => {
      n += 1;
      if (n === 1) return new Promise<DecryptedSnapshot>(() => {});
      return Promise.reject(new ApiErrorResponse(409, { code: "conflict", message: "stale" }));
    });
    vi.spyOn(transport.notes, "readBody").mockResolvedValue({
      noteId: NOTE_ID,
      snapshotId: "snap-theirs",
      opCount: 1,
      body: "Theirs",
    });
    render(() => <NoteEditor initialSnapshot={makeSnapshot("Hello")} />);
    typeInEditor(" slow");
    await vi.advanceTimersByTimeAsync(1500);
    await vi.advanceTimersByTimeAsync(SAVE_STALL_MS);

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await settle();
    expect(screen.getByText(/changed somewhere else/i)).toBeInTheDocument();
    expect(patchSpy).toHaveBeenCalledTimes(2);
  });

  it.each([
    {
      failure: "the network was unreachable",
      error: networkError(),
      retried: true,
    },
    {
      failure: "there is no room left",
      error: new ApiErrorResponse(402, { code: "quota_exceeded", message: "full" }),
      retried: false,
    },
    {
      failure: "the server refused it",
      error: new ApiErrorResponse(400, { code: "invalid_input", message: "no" }),
      retried: false,
    },
    {
      failure: "the note changed elsewhere",
      error: new ApiErrorResponse(409, { code: "conflict", message: "moved" }),
      retried: false,
    },
  ])("back online, a save that failed because $failure is sent again: $retried", async ({
    error,
    retried,
  }) => {
    patchSpy.mockRejectedValueOnce(error);
    patchSpy.mockImplementation(async (_id: string, input: PatchBodyInput) => ({
      noteId: NOTE_ID,
      snapshotId: "snap-next",
      opCount: input.opCount,
      body: input.body,
    }));
    renderRouted(() => <NoteEditor initialSnapshot={makeSnapshot("Hello")} />, "/notes/note-test");
    typeInEditor(" offline");
    await vi.advanceTimersByTimeAsync(1500);
    await settle();
    expect(screen.queryByText(/^Saved/)).toBeNull();

    window.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(5000);
    expect(screen.queryByText(/^Saved/) !== null).toBe(retried);
    if (retried) {
      expect(patchSpy).toHaveBeenLastCalledWith(
        NOTE_ID,
        expect.objectContaining({ body: expect.stringContaining("offline") }),
      );
    }
  });

  it("asks before the page is left only while a save is pending or failed", async () => {
    const held = holdSaves(patchSpy);
    render(() => <NoteEditor initialSnapshot={makeSnapshot("Hello")} />);
    expect(asksBeforeLeaving()).toBe(false);

    typeInEditor(" words");
    await settle();
    expect(asksBeforeLeaving()).toBe(true);
    await vi.advanceTimersByTimeAsync(1500);
    expect(asksBeforeLeaving()).toBe(true);
    held[0]?.resolve();
    await settle();
    expect(asksBeforeLeaving()).toBe(false);

    patchSpy.mockRejectedValue(networkError());
    typeInEditor(" more");
    await vi.advanceTimersByTimeAsync(1500);
    expect(asksBeforeLeaving()).toBe(true);
  });

  describe("text whose save did not land", () => {
    const never = () => new Promise<DecryptedSnapshot>(() => {});

    /** Type `text` in a page that then goes, with its save never answered. */
    async function leaveUnsaved(text: string) {
      patchSpy.mockImplementation(never);
      render(() => <NoteEditor initialSnapshot={makeSnapshot("Hello")} />);
      typeInEditor(text);
      await vi.advanceTimersByTimeAsync(1500);
      reloadPage();
    }

    async function open(snapshot = makeSnapshot("Hello")) {
      render(() => <NoteEditor initialSnapshot={snapshot} />);
      await settle();
    }

    it.each([
      {
        how: "a reload during its save",
        leave: async () => {
          await vi.advanceTimersByTimeAsync(1500);
          reloadPage();
        },
      },
      {
        how: "a reload before its save went out",
        leave: async () => {
          await settle();
          window.dispatchEvent(new Event("pagehide"));
          await settle();
          reloadPage();
        },
      },
      {
        how: "leaving the note with the conflict card up",
        leave: async (unmount: () => void) => {
          patchSpy.mockRejectedValue(
            new ApiErrorResponse(409, { code: "conflict", message: "moved" }),
          );
          await vi.advanceTimersByTimeAsync(1500);
          unmount();
          await settle();
        },
      },
    ])("is offered back after $how, and goes once it is saved", async ({ leave }) => {
      patchSpy.mockImplementation(never);
      const before = render(() => <NoteEditor initialSnapshot={makeSnapshot("Hello")} />);
      typeInEditor(" lost words");
      await leave(before.unmount);
      patchSpy.mockReset();
      const held = holdSaves(patchSpy);

      await open();
      const surface = screen.getByTestId("note-editor-surface");
      expect(screen.getByTestId("editor-draft")).toHaveTextContent(/not saved/i);
      expect(surface.textContent).not.toContain("lost words");
      expect(patchSpy).not.toHaveBeenCalled();

      fireEvent.click(screen.getByRole("button", { name: "Restore" }));
      await settle();
      expect(surface.textContent).toContain("lost words");
      expect(screen.queryByTestId("editor-draft")).toBeNull();
      expect(held[0]?.input.previousSnapshotId).toBe(INITIAL_SNAPSHOT_ID);
      expect(held[0]?.input.body).toContain("lost words");
      expect(await keptHere()).toHaveLength(1);

      held[0]?.resolve();
      await settle();
      expect(await keptHere()).toEqual([]);
    });

    it("is thrown away on Discard, and dropped unasked when the note has it already", async () => {
      await leaveUnsaved(" unwanted");
      await open();
      fireEvent.click(screen.getByRole("button", { name: "Discard" }));
      await settle();
      expect(screen.queryByTestId("editor-draft")).toBeNull();
      expect(await keptHere()).toEqual([]);

      reloadPage();
      await leaveUnsaved(" landed after all");
      const [text] = await keptHere();
      await open({ ...makeSnapshot(text), snapshotId: "snap-landed" });
      expect(screen.queryByTestId("editor-draft")).toBeNull();
      expect(await keptHere()).toEqual([]);
    });

    it("is not offered while an editor still holds it, and is once that lets go", async () => {
      patchSpy.mockImplementation(never);
      const holder = render(() => <NoteEditor initialSnapshot={makeSnapshot("Hello")} />);
      typeInEditor(" here");
      await vi.advanceTimersByTimeAsync(1500);
      const opened = render(() => <NoteEditor initialSnapshot={makeSnapshot("Hello")} />);
      await settle();
      expect(await keptHere()).toHaveLength(1);
      expect(opened.queryAllByTestId("editor-draft")).toEqual([]);

      // Closed with its save hanging, over a lock, it is let go only as that is
      // given up on.
      holder.unmount();
      forgetUnsavedEdits();
      await settle();
      expect(opened.queryAllByTestId("editor-draft")).toEqual([]);
      await vi.advanceTimersByTimeAsync(SAVE_STALL_MS);
      await settle();
      expect(opened.getByTestId("editor-draft")).toBeInTheDocument();
    });

    it("meets the conflict card when a retried save has landed here since", async () => {
      await leaveUnsaved(" older");
      let head = makeSnapshot("Hello");
      let online = true;
      patchSpy.mockImplementation(async (_id: string, input: PatchBodyInput) => {
        if (!online) throw networkError();
        if (input.previousSnapshotId !== head.snapshotId) {
          throw new ApiErrorResponse(409, { code: "conflict", message: "stale" });
        }
        head = { ...head, snapshotId: "snap-retried", opCount: input.opCount, body: input.body };
        return head;
      });
      vi.spyOn(transport.notes, "readBody").mockImplementation(async () => head);
      await open();
      online = false;
      typeInEditor(" newer");
      await vi.advanceTimersByTimeAsync(1500);
      online = true;
      window.dispatchEvent(new Event("online"));
      await settle();
      expect(head.body).toContain("newer");

      fireEvent.click(screen.getByRole("button", { name: "Restore" }));
      await settle();
      expect(screen.getByText(/changed somewhere else/i)).toBeInTheDocument();
      expect(head.body).toContain("newer");
    });

    it("is never written over by its editor once another account is in this page", async () => {
      beginSession("bearer-a", "account-a");
      const held = holdSaves(patchSpy);
      const editor = render(() => <NoteEditor initialSnapshot={makeSnapshot("Hello")} />);
      typeInEditor(" one");
      await vi.advanceTimersByTimeAsync(1500);
      typeInEditor(" two");
      await settle();
      editor.unmount();
      await settle();
      const left = await transport.noteDrafts.list(NOTE_ID);
      expect(left).toHaveLength(1);

      beginSession("bearer-b", "account-b");
      held[0]?.resolve();
      await vi.advanceTimersByTimeAsync(1000);
      expect(await transport.noteDrafts.list(NOTE_ID)).toEqual(left);
      sessionStore.signOut();
    });

    it("stays offered beside newer typing, and waits for it to be saved", async () => {
      await leaveUnsaved(" older");
      const held = holdSaves(patchSpy);
      await open();
      typeInEditor(" newer");
      await vi.advanceTimersByTimeAsync(1500);
      expect(screen.getByRole("button", { name: "Restore" })).toBeDisabled();
      expect(await keptHere()).toEqual([
        expect.stringContaining("newer"),
        expect.stringContaining("older"),
      ]);

      held[0]?.resolve();
      await settle();
      expect(screen.getByRole("button", { name: "Restore" })).toBeEnabled();
      expect(await keptHere()).toEqual([expect.stringContaining("older")]);
    });

    it("outlives a save of what was typed before it", async () => {
      const held = holdSaves(patchSpy);
      render(() => <NoteEditor initialSnapshot={makeSnapshot("Hello")} />);
      typeInEditor(" first");
      await vi.advanceTimersByTimeAsync(1500);
      typeInEditor(" second");
      await vi.advanceTimersByTimeAsync(400);
      held[0]?.resolve();
      await vi.advanceTimersByTimeAsync(1100);
      expect(await keptHere()).toEqual([expect.stringContaining("second")]);

      held[1]?.resolve();
      await vi.advanceTimersByTimeAsync(5000);
      expect(await keptHere()).toEqual([]);
    });

    it("does not stop a save when the device cannot keep it", async () => {
      for (const call of ["save", "list", "delete"] as const) {
        vi.spyOn(transport.noteDrafts, call).mockRejectedValue(new Error("no storage"));
      }
      const held = holdSaves(patchSpy);
      await open();
      typeInEditor(" words");
      await vi.advanceTimersByTimeAsync(1500);
      held[0]?.resolve();
      await settle();
      expect(screen.getByText(/^Saved/)).toBeInTheDocument();
    });
  });
});
