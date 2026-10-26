/**
 * Integration test: render NoteReadView against the seeded fake transport and
 * exercise the error paths the surface handles.
 */

import { MemoryRouter, Route } from "@solidjs/router";
import { render, screen, waitFor } from "@solidjs/testing-library";
import type { JSX } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { NoteReadView } from "@/components/notes/NoteReadView";
import { ApiErrorResponse } from "@/lib/api/errors";
import { _resetNotesStoreForTests, refetchNotes } from "@/lib/notes/store";
import { sessionStore } from "@/lib/session";
import { transport } from "@/lib/transport";
import { seed } from "../../../support/fake-transport";
import { lockForTest, unlockForTest } from "../../../support/unlock";

// NoteReadView embeds NoteRightPane, which uses useNavigate — renders need a
// Router context.
function renderView(component: () => JSX.Element) {
  return render(() => (
    <MemoryRouter>
      <Route path="*" component={component} />
    </MemoryRouter>
  ));
}

beforeEach(() => {
  sessionStore.signOut();
  lockForTest();
  seed();
  _resetNotesStoreForTests();
});

afterEach(() => {
  sessionStore.signOut();
  lockForTest();
});

describe("NoteReadView", () => {
  it("renders the seeded note body", async () => {
    await unlockForTest();
    renderView(() => <NoteReadView noteId="note-001" />);
    await waitFor(() => expect(screen.getByText(/First capture body/)).toBeInTheDocument(), {
      timeout: 3000,
    });
  });

  it("shows the not-found state for an unknown note id", async () => {
    await unlockForTest();
    renderView(() => <NoteReadView noteId="note-does-not-exist" />);
    await waitFor(() => expect(screen.getByText("Note not found.")).toBeInTheDocument(), {
      timeout: 3000,
    });
  });

  it("opens a trashed note as a notice, never as an editor whose saves fail", async () => {
    // The server still serves a trashed note's body (for restore) but refuses
    // every write to it, so an editor here would fail each save with a 404.
    await unlockForTest();
    await transport.notes.delete("note-002");
    renderView(() => <NoteReadView noteId="note-002" />);
    await waitFor(
      () => expect(screen.getByText("This note is in the trash.")).toBeInTheDocument(),
      {
        timeout: 3000,
      },
    );
    expect(screen.queryByTestId("note-editor-surface")).toBeNull();
  });

  it("keeps the editor, and its unsaved text, when the open note is trashed elsewhere", async () => {
    await unlockForTest();
    renderView(() => <NoteReadView noteId="note-002" />);
    await waitFor(() => expect(screen.getByTestId("note-editor-surface")).toBeInTheDocument(), {
      timeout: 3000,
    });
    await transport.notes.delete("note-002");
    refetchNotes();
    await new Promise((r) => setTimeout(r, 300));
    expect(screen.getByTestId("note-editor-surface")).toBeInTheDocument();
    expect(screen.queryByText("This note is in the trash.")).toBeNull();
  });

  it("calls onUnauthorized when the vault is locked", async () => {
    // Lock AFTER the render's setup: a locked vault has no content key in
    // memory, so reads are refused. The body read is under test; the notes
    // list behind the view would be refused too, with nothing to catch it.
    lockForTest();
    const list = vi.spyOn(transport.notes, "list").mockResolvedValue([]);
    onTestFinished(() => list.mockRestore());
    const onUnauthorized = vi.fn();
    renderView(() => <NoteReadView noteId="note-001" onUnauthorized={onUnauthorized} />);
    await waitFor(() => expect(onUnauthorized).toHaveBeenCalled(), { timeout: 1000 });
  });

  it("shows the network-error state and Try again button on a server error", async () => {
    await unlockForTest();
    const read = vi
      .spyOn(transport.notes, "readBody")
      .mockRejectedValue(
        new ApiErrorResponse(500, { code: "server_error", message: "Synthetic backend failure" }),
      );
    onTestFinished(() => read.mockRestore());
    renderView(() => <NoteReadView noteId="note-001" />);
    await waitFor(() => expect(screen.getByText(/Couldn't load this note/)).toBeInTheDocument(), {
      timeout: 3000,
    });
    expect(screen.getByRole("button", { name: /Try again/ })).toBeInTheDocument();
  });
});
