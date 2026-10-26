/**
 * Unlock returns the user to the note they had open. If that note will not
 * load, the workspace must still open around it: the explorer usable, and the
 * failure shown on the note alone, never a whole app stuck on loading.
 */

import { createMemoryHistory, MemoryRouter, Route } from "@solidjs/router";
import { render, screen, waitFor } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { Sidebar } from "@/components/chrome/Sidebar";
import { WorkspaceShell } from "@/components/chrome/WorkspaceShell";
import { NoteReadView } from "@/components/notes/NoteReadView";
import { ApiErrorResponse } from "@/lib/api/errors";
import { _resetFolderSettingsStoreForTests } from "@/lib/folders/settings-store";
import { _resetNotesStoreForTests } from "@/lib/notes/store";
import { sessionStore } from "@/lib/session";
import { applyExpandedFolders } from "@/lib/theme";
import { transport } from "@/lib/transport";
import { seed } from "../../../support/fake-transport";
import { lockForTest, unlockForTest } from "../../../support/unlock";

beforeEach(async () => {
  sessionStore.signOut();
  lockForTest();
  seed();
  _resetNotesStoreForTests();
  _resetFolderSettingsStoreForTests();
  applyExpandedFolders(new Set(["captures"]));
  await unlockForTest();
});

afterEach(() => {
  sessionStore.signOut();
  lockForTest();
});

describe("a note that fails to load after unlock", () => {
  it("still opens the workspace, with the error on the note only", async () => {
    const read = vi
      .spyOn(transport.notes, "readBody")
      .mockRejectedValue(
        new ApiErrorResponse(500, { code: "server_error", message: "Synthetic backend failure" }),
      );
    onTestFinished(() => read.mockRestore());
    const history = createMemoryHistory();
    history.set({ value: "/notes/note-001" });
    render(() => (
      <MemoryRouter history={history}>
        <Route
          path="*"
          component={() => (
            <WorkspaceShell sidebar={<Sidebar />}>
              <NoteReadView noteId="note-001" />
            </WorkspaceShell>
          )}
        />
      </MemoryRouter>
    ));

    await waitFor(() => expect(screen.getByText(/Couldn't load this note/)).toBeInTheDocument(), {
      timeout: 3000,
    });
    expect(screen.getByRole("button", { name: /Try again/ })).toBeInTheDocument();
    // The explorer rendered its tree, so the user can open something else.
    await waitFor(() => expect(screen.getByTestId("sidebar")).toHaveTextContent(/captures/));
    expect(screen.queryByText("Loading…")).toBeNull();
  });
});
