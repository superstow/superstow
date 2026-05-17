/**
 * Integration test for the note-explorer sidebar. Renders against the
 * seeded mock account and verifies tree grouping, link wiring, and
 * active-row highlighting.
 */

import { createMemoryHistory, MemoryRouter, Route } from "@solidjs/router";
import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import type { JSX } from "solid-js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Sidebar } from "@/components/chrome/Sidebar";
import { api } from "@/lib/api/client";
import { install } from "@/lib/api/mock/install";
import { refetchNotes } from "@/lib/notes/store";
import { clearBearer } from "@/lib/session";

function renderAt(path: string, component: () => JSX.Element) {
  const history = createMemoryHistory();
  history.set({ value: path });
  return render(() => (
    <MemoryRouter history={history}>
      <Route path="*" component={component} />
    </MemoryRouter>
  ));
}

const originalFetch = globalThis.fetch;

beforeEach(async () => {
  (globalThis as { window?: object }).window ??= {};
  (window as unknown as Record<string, unknown>).__mvMockLatency = false;
  clearBearer();
  await install();
  // The shared notes resource was created at module load; flush it so
  // each test sees a freshly-seeded store.
  await refetchNotes();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  clearBearer();
});

describe("Sidebar", () => {
  it("renders the seeded notes grouped under their folders", async () => {
    renderAt("/welcome", () => <Sidebar />);
    await waitFor(() => expect(screen.getByText("captures")).toBeInTheDocument(), {
      timeout: 3000,
    });
    expect(screen.getByText("decisions")).toBeInTheDocument();
    expect(screen.getByText("projects")).toBeInTheDocument();
    expect(screen.getByText("2026-05-16")).toBeInTheDocument();
    expect(screen.getByText("mock-layer")).toBeInTheDocument();
    expect(screen.getByText("mondview-mvp")).toBeInTheDocument();
  });

  it("links each leaf to /notes/[id]", async () => {
    renderAt("/welcome", () => <Sidebar />);
    await waitFor(() => expect(screen.getByText("2026-05-16")).toBeInTheDocument());
    const link = screen.getByText("2026-05-16").closest("a");
    expect(link).not.toBeNull();
    expect(link!.getAttribute("href")).toBe("/notes/note-001");
  });

  it("marks the row matching the current /notes/[id] as the active page", async () => {
    renderAt("/notes/note-002", () => <Sidebar />);
    await waitFor(() => expect(screen.getByText("mock-layer")).toBeInTheDocument());
    const active = screen.getByText("mock-layer").closest("a");
    expect(active?.getAttribute("aria-current")).toBe("page");
    const inactive = screen.getByText("2026-05-16").closest("a");
    expect(inactive?.getAttribute("aria-current")).toBeNull();
  });

  it("renames a note via right-click → Rename → inline edit → Enter", async () => {
    renderAt("/welcome", () => <Sidebar />);
    await waitFor(() => expect(screen.getByText("2026-05-16")).toBeInTheDocument());

    const link = screen.getByText("2026-05-16").closest("a")!;
    fireEvent.contextMenu(link, { clientX: 100, clientY: 100 });
    await waitFor(() => expect(screen.getByTestId("context-menu")).toBeInTheDocument());

    fireEvent.click(screen.getByRole("menuitem", { name: /Rename/i }));
    const input = await screen.findByTestId("rename-input");
    fireEvent.input(input, { target: { value: "captures/renamed-row" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => expect(screen.getByText("renamed-row")).toBeInTheDocument(), {
      timeout: 3000,
    });
    expect(screen.queryByText("2026-05-16")).toBeNull();
  });

  it("two-click confirm soft-deletes a note", async () => {
    renderAt("/welcome", () => <Sidebar />);
    await waitFor(() => expect(screen.getByText("mock-layer")).toBeInTheDocument());

    const link = screen.getByText("mock-layer").closest("a")!;
    fireEvent.contextMenu(link, { clientX: 100, clientY: 100 });
    await waitFor(() => expect(screen.getByTestId("context-menu")).toBeInTheDocument());

    fireEvent.click(screen.getByRole("menuitem", { name: /^Delete$/i }));
    // Menu closes after a select; reopen and confirm.
    fireEvent.contextMenu(link, { clientX: 100, clientY: 100 });
    await waitFor(() => expect(screen.getByTestId("context-menu")).toBeInTheDocument());
    fireEvent.click(screen.getByRole("menuitem", { name: /Click again to delete/i }));

    await waitFor(() => expect(screen.queryByText("mock-layer")).toBeNull(), { timeout: 3000 });
  });

  it("renames a folder and rewrites every descendant's path", async () => {
    renderAt("/welcome", () => <Sidebar />);
    await waitFor(() => expect(screen.getByText("captures")).toBeInTheDocument());

    const folderBtn = screen.getByText("captures").closest("button")!;
    fireEvent.contextMenu(folderBtn, { clientX: 100, clientY: 100 });
    await waitFor(() => expect(screen.getByTestId("context-menu")).toBeInTheDocument());

    fireEvent.click(screen.getByRole("menuitem", { name: /Rename folder/i }));
    const input = await screen.findByTestId("rename-input");
    fireEvent.input(input, { target: { value: "inbox" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => expect(screen.getByText("inbox")).toBeInTheDocument(), { timeout: 3000 });
    expect(screen.queryByText("captures")).toBeNull();

    // Verify via the API the underlying note now lives under inbox/.
    const list = await api.notes.list();
    const renamed = list.find((n) => n.note_id === "note-001");
    expect(renamed?.path).toBe("inbox/2026-05-16");
  });

  it("surfaces a Trash pseudo-folder containing soft-deleted notes; restore returns them", async () => {
    await api.notes.delete("note-001");
    await refetchNotes();
    renderAt("/welcome", () => <Sidebar />);
    await waitFor(() => expect(screen.getByTestId("trash-folder")).toBeInTheDocument(), {
      timeout: 3000,
    });
    fireEvent.click(screen.getByTestId("trash-folder"));

    const trashedRow = await screen.findByText("2026-05-16");
    fireEvent.contextMenu(trashedRow.closest("a")!, { clientX: 100, clientY: 100 });
    await waitFor(() => expect(screen.getByTestId("context-menu")).toBeInTheDocument());
    fireEvent.click(screen.getByRole("menuitem", { name: /Restore/i }));

    // After restore the row exits Trash and reappears under captures.
    await waitFor(() => expect(screen.getByText("captures")).toBeInTheDocument(), {
      timeout: 3000,
    });
    expect(screen.queryByTestId("trash-folder")).toBeNull();
  });

  it("opens the context menu via Shift+F10 on a note row", async () => {
    renderAt("/welcome", () => <Sidebar />);
    await waitFor(() => expect(screen.getByText("2026-05-16")).toBeInTheDocument());
    const link = screen.getByText("2026-05-16").closest("a")!;
    link.focus();
    fireEvent.keyDown(link, { key: "F10", shiftKey: true });
    await waitFor(() => expect(screen.getByTestId("context-menu")).toBeInTheDocument());
    expect(screen.getByRole("menuitem", { name: /Rename/i })).toBeInTheDocument();
  });

  it("rejects an invalid rename path with a surfaced error", async () => {
    renderAt("/welcome", () => <Sidebar />);
    await waitFor(() => expect(screen.getByText("2026-05-16")).toBeInTheDocument());
    const link = screen.getByText("2026-05-16").closest("a")!;
    fireEvent.contextMenu(link, { clientX: 100, clientY: 100 });
    await waitFor(() => expect(screen.getByTestId("context-menu")).toBeInTheDocument());
    fireEvent.click(screen.getByRole("menuitem", { name: /Rename/i }));
    const input = await screen.findByTestId("rename-input");
    fireEvent.input(input, { target: { value: "../escape" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() =>
      expect(screen.getByText(/'\.\.' or '\.' is not allowed/)).toBeInTheDocument(),
    );
  });

  it("Delete forever requires two clicks and removes the note from the store", async () => {
    await api.notes.delete("note-002");
    await refetchNotes();
    renderAt("/welcome", () => <Sidebar />);
    await waitFor(() => expect(screen.getByTestId("trash-folder")).toBeInTheDocument(), {
      timeout: 3000,
    });
    fireEvent.click(screen.getByTestId("trash-folder"));

    const trashedRow = await screen.findByText("mock-layer");
    const link = trashedRow.closest("a")!;
    fireEvent.contextMenu(link, { clientX: 100, clientY: 100 });
    await waitFor(() => expect(screen.getByTestId("context-menu")).toBeInTheDocument());
    fireEvent.click(screen.getByRole("menuitem", { name: /^Delete forever$/i }));

    fireEvent.contextMenu(link, { clientX: 100, clientY: 100 });
    await waitFor(() => expect(screen.getByTestId("context-menu")).toBeInTheDocument());
    fireEvent.click(screen.getByRole("menuitem", { name: /Click again to delete forever/i }));

    await waitFor(() => expect(screen.queryByText("mock-layer")).toBeNull(), { timeout: 3000 });
    const all = await api.notes.list({ include_deleted: true });
    expect(all.find((n) => n.note_id === "note-002")).toBeUndefined();
  });
});
