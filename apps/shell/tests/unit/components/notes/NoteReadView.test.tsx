/**
 * Integration test: render NoteReadView against the seeded fake engine and
 * exercise the error paths the surface handles.
 */

import { MemoryRouter, Route } from "@solidjs/router";
import { render, screen, waitFor } from "@solidjs/testing-library";
import type { JSX } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NoteReadView } from "@/components/notes/NoteReadView";
import { _resetNotesStoreForTests } from "@/lib/notes/store";
import { sessionStore } from "@/lib/session";
import { install } from "../../../support/fake-engine";
import { failCommand } from "../../../support/invoke-stub";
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
  install();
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

  it("calls onUnauthorized when the vault is locked", async () => {
    // Lock AFTER the render's setup: a locked vault is the desktop equivalent
    // of the old "no content key in memory" state (browser crypto is retired —
    // the engine holds the key and refuses reads while locked).
    lockForTest();
    const onUnauthorized = vi.fn();
    renderView(() => <NoteReadView noteId="note-001" onUnauthorized={onUnauthorized} />);
    await waitFor(() => expect(onUnauthorized).toHaveBeenCalled(), { timeout: 1000 });
  });

  it("shows the network-error state and Try again button on a server error", async () => {
    await unlockForTest();
    // desktop wire: no mock fail-knob — fail the read at the command boundary
    // instead, in the command layer's rejection shape.
    failCommand("read_body", "Synthetic backend failure");
    renderView(() => <NoteReadView noteId="note-001" />);
    await waitFor(() => expect(screen.getByText(/Couldn't load this note/)).toBeInTheDocument(), {
      timeout: 3000,
    });
    expect(screen.getByRole("button", { name: /Try again/ })).toBeInTheDocument();
  });
});
