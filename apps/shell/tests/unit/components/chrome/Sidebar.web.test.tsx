/**
 * The explorer in the web build. The web app has no agent path until the
 * user-run bridge exists, so the review row and the share and trust controls
 * must be absent rather than switches wired to nothing.
 */

import { createMemoryHistory, MemoryRouter, Route } from "@solidjs/router";
import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Sidebar } from "@/components/chrome/Sidebar";
import { _resetFolderSettingsStoreForTests } from "@/lib/folders/settings-store";
import { _resetNotesStoreForTests } from "@/lib/notes/store";
import { sessionStore } from "@/lib/session";
import { applyBookmarks, applyExpandedFolders } from "@/lib/theme";
import { install } from "../../../support/fake-engine";
import { lockForTest, unlockForTest } from "../../../support/unlock";

vi.mock("@/lib/platform", () => ({ IS_DESKTOP: false }));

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
  install();
  _resetNotesStoreForTests();
  _resetFolderSettingsStoreForTests();
  applyExpandedFolders(new Set(["captures", "decisions", "projects"]));
  applyBookmarks([]);
  await unlockForTest();
});

afterEach(() => {
  sessionStore.signOut();
  lockForTest();
});

describe("Sidebar (web build)", () => {
  it("has the review row: bridges bring agent proposals to the web too", async () => {
    renderSidebar();
    await waitFor(() => expect(screen.getByText("decisions")).toBeInTheDocument(), {
      timeout: 3000,
    });
    expect(screen.getByTestId("pending-proposals-row")).toBeInTheDocument();
  });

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
