/**
 * Moving from one note to another stays on the same route, so the router
 * keeps the route mounted. The note view must still start fresh: after a save
 * in the first note, the second must show its own text, not the first's.
 */

import { createMemoryHistory, MemoryRouter, Route } from "@solidjs/router";
import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { _resetNotesStoreForTests } from "@/lib/notes/store";
import { sessionStore } from "@/lib/session";
import { transport } from "@/lib/transport";
import NoteRoute from "@/routes/(app)/notes/[id]";
import { install } from "../../support/fake-engine";
import { lockForTest, unlockForTest } from "../../support/unlock";

beforeEach(async () => {
  sessionStore.signOut();
  install();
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
    const history = createMemoryHistory();
    history.set({ value: "/notes/note-001" });
    render(() => (
      <MemoryRouter history={history}>
        <Route path="/notes/:id" component={NoteRoute} />
      </MemoryRouter>
    ));

    await waitFor(() => expect(surfaceText()).toContain("First capture body"), { timeout: 3000 });
    const editable = screen
      .getByTestId("note-editor-surface")
      .querySelector<HTMLElement>("[contenteditable]");
    if (!editable) throw new Error("no editor");
    editable.textContent = `${editable.textContent} edited`;
    fireEvent.input(editable, { bubbles: true });
    await waitFor(() => expect(saved).toHaveBeenCalled(), { timeout: 3000 });
    await saved.mock.results[0]?.value;

    history.set({ value: "/notes/note-002" });
    await waitFor(() => expect(surfaceText()).toContain("Mock-layer pattern body"), {
      timeout: 3000,
    });
    expect(surfaceText()).not.toContain("First capture");
  });
});
