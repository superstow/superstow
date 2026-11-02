/**
 * The explorer's context menus: agent access is set from one "Agent access"
 * entry, never from separate share and trust switches.
 */

import { createMemoryHistory, MemoryRouter, Route } from "@solidjs/router";
import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Sidebar } from "@/components/chrome/Sidebar";
import { _resetFolderSettingsStoreForTests } from "@/lib/folders/settings-store";
import { _resetNotesStoreForTests } from "@/lib/notes/store";
import { sessionStore } from "@/lib/session";
import { applyBookmarks, applyExpandedFolders } from "@/lib/theme";
import { seed } from "../../../support/fake-transport";
import { lockForTest, unlockForTest } from "../../../support/unlock";

function renderSidebar() {
  const history = createMemoryHistory();
  history.set({ value: "/welcome" });
  return render(() => (
    <MemoryRouter history={history}>
      <Route path="*" component={() => <Sidebar />} />
    </MemoryRouter>
  ));
}

beforeEach(async () => {
  sessionStore.signOut();
  seed();
  _resetNotesStoreForTests();
  _resetFolderSettingsStoreForTests();
  await unlockForTest();
  applyExpandedFolders(new Set(["captures", "decisions", "projects"]));
  applyBookmarks([]);
});

afterEach(() => {
  sessionStore.signOut();
  lockForTest();
});

describe("Sidebar context menus", () => {
  it("offers agent access on a folder", async () => {
    renderSidebar();
    await waitFor(() => expect(screen.getByText("decisions")).toBeInTheDocument(), {
      timeout: 3000,
    });

    fireEvent.contextMenu(screen.getByText("decisions"), { clientX: 50, clientY: 50 });
    await waitFor(() => expect(screen.getByTestId("context-menu")).toBeInTheDocument());
    expect(screen.getByRole("menuitem", { name: "Move to trash" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: /Agent access/ })).toBeInTheDocument();
    fireEvent.keyDown(document, { key: "Escape" });

    fireEvent.contextMenu(screen.getByText("mock-layer"), { clientX: 50, clientY: 50 });
    await waitFor(() => expect(screen.getByTestId("context-menu")).toBeInTheDocument());
    expect(screen.queryByRole("menuitem", { name: /shar/i })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: /trust/i })).toBeNull();
  });
});
