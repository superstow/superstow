/**
 * Moving from one note to another stays on the same route, so the router
 * keeps the route mounted. The note view must still start fresh: after a save
 * in the first note, the second must show its own text, not the first's.
 */

import { Route } from "@solidjs/router";
import { fireEvent, screen, waitFor } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { markNewNote } from "@/lib/notes/new-note";
import { _resetNotesStoreForTests, refetchNotes } from "@/lib/notes/store";
import { sessionStore } from "@/lib/session";
import { transport } from "@/lib/transport";
import NoteRoute from "@/routes/(app)/notes/[id]";
import { seed, store } from "../../support/fake-transport";
import { renderRoutes } from "../../support/router";
import { lockForTest, unlockForTest } from "../../support/unlock";

beforeEach(async () => {
  sessionStore.signOut();
  seed();
  _resetNotesStoreForTests();
  await unlockForTest();
});

afterEach(() => {
  sessionStore.signOut();
  lockForTest();
  vi.restoreAllMocks();
});

const surfaceText = () => screen.getByTestId("note-editor-surface").textContent ?? "";

describe("note route", () => {
  it("shows the next note's own text after a save in the last one", async () => {
    const saved = vi.spyOn(transport.notes, "patchBody");
    const { history } = renderRoutes("/notes/note-001", () => (
      <Route path="/notes/:id" component={NoteRoute} />
    ));

    await waitFor(() => expect(surfaceText()).toContain("First capture body"));
    const editable = screen
      .getByTestId("note-editor-surface")
      .querySelector<HTMLElement>("[contenteditable]");
    if (!editable) throw new Error("no editor");
    editable.textContent = `${editable.textContent} edited`;
    fireEvent.input(editable, { bubbles: true });
    await waitFor(() => expect(saved).toHaveBeenCalled());
    await saved.mock.results[0]?.value;

    history.set({ value: "/notes/note-002" });
    await waitFor(() => expect(surfaceText()).toContain("Mock-layer pattern body"));
    expect(surfaceText()).not.toContain("First capture");
  });

  function renderRoute(path: string) {
    renderRoutes(path, () => <Route path="/notes/:id" component={NoteRoute} />);
  }

  it("focuses the title of a note just made, with its name selected", async () => {
    markNewNote("note-001");
    renderRoute("/notes/note-001");
    const title = (await screen.findByTestId("note-title")) as HTMLInputElement;
    await waitFor(() => expect(document.activeElement).toBe(title));
    expect(title.selectionStart).toBe(0);
    expect(title.selectionEnd).toBe(title.value.length);

    // Enter names it and carries on into the text.
    fireEvent.keyDown(title, { key: "Enter" });
    const editable = screen
      .getByTestId("note-editor-surface")
      .querySelector<HTMLElement>("[contenteditable]");
    expect(document.activeElement).toBe(editable);
  });

  it("leaves focus alone when opening a note that already exists", async () => {
    // Marked for another note: this one was not just made.
    markNewNote("note-002");
    renderRoute("/notes/note-001");
    const title = await screen.findByTestId("note-title");
    await waitFor(() => expect(surfaceText()).toContain("First capture body"));
    expect(document.activeElement).not.toBe(title);
  });

  /** Type `value` into the title of the open note and press Enter. */
  async function retitle(value: string) {
    const title = (await screen.findByTestId("note-title")) as HTMLInputElement;
    await waitFor(() => expect(title.value).not.toBe(""));
    title.focus();
    fireEvent.input(title, { target: { value } });
    fireEvent.keyDown(title, { key: "Enter" });
    return title;
  }

  it("refuses a title holding a character links use, and keeps what was typed", async () => {
    renderRoute("/notes/note-001");
    const title = await retitle("Plan #2");

    expect(await screen.findByRole("alert")).toHaveTextContent(/used for links between notes/);
    expect(title.value).toBe("Plan #2");
    expect(title).toHaveAccessibleDescription(/used for links between notes/);
    expect(store.notes.get("note-001")?.path).toBe("captures/2026-05-16");
  });

  it("refuses a title another note in the folder already has, ignoring case", async () => {
    await transport.notes.createNote({ body: "", path: "captures/Taken" });
    refetchNotes();
    renderRoute("/notes/note-001");
    await retitle("taken");

    expect(await screen.findByRole("alert")).toHaveTextContent(
      'A note named "taken" is already there.',
    );
    expect(store.notes.get("note-001")?.path).toBe("captures/2026-05-16");
  });
});
