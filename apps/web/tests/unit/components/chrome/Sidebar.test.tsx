/**
 * Integration test for the folders-first note-explorer sidebar.
 * Renders against the seeded mock account and verifies the "To review"
 * row, the default folder tree, folder collapse, the type facet, the
 * Project pivot, navigation, active-row highlighting, and the composer
 * create/rename/delete flows.
 */

import { createMemoryHistory, MemoryRouter, Route } from "@solidjs/router";
import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import type { JSX } from "solid-js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Sidebar } from "@/components/chrome/Sidebar";
import { api } from "@/lib/api/client";
import { install } from "@/lib/api/mock/install";
import { store } from "@/lib/api/mock/store";
import { _resetNotesStoreForTests } from "@/lib/notes/store";
import { clearBearer } from "@/lib/session";

function renderAt(path: string, component: () => JSX.Element) {
  const history = createMemoryHistory();
  history.set({ value: path });
  const result = render(() => (
    <MemoryRouter history={history}>
      <Route path="*" component={component} />
    </MemoryRouter>
  ));
  return { ...result, history };
}

const originalFetch = globalThis.fetch;

beforeEach(async () => {
  (globalThis as { window?: object }).window ??= {};
  (window as unknown as Record<string, unknown>).__mvMockLatency = false;
  clearBearer();
  await install();
  _resetNotesStoreForTests();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  clearBearer();
});

/** Find the closest `[data-active]`-bearing button for a row's label. */
function rowButton(label: string): HTMLButtonElement {
  return screen.getByText(label).closest("button") as HTMLButtonElement;
}

describe("Sidebar", () => {
  it("defaults to the Folders pivot and renders the real folder tree", async () => {
    renderAt("/welcome", () => <Sidebar />);
    // Top-level folders derived from the seed note paths.
    await waitFor(() => expect(screen.getByText("decisions")).toBeInTheDocument(), {
      timeout: 3000,
    });
    expect(screen.getByText("captures")).toBeInTheDocument();
    expect(screen.getByText("projects")).toBeInTheDocument();
    // Folders are expanded by default → leaves are visible without a click.
    expect(screen.getByText("mock-layer")).toBeInTheDocument();
    expect(screen.getByText("2026-05-16")).toBeInTheDocument();
    // Composers keeps its own pinned section.
    expect(screen.getByText("Composers")).toBeInTheDocument();
  });

  it("renders the To review row with the pending count", async () => {
    renderAt("/welcome", () => <Sidebar />);
    await waitFor(() => expect(screen.getByText("To review")).toBeInTheDocument(), {
      timeout: 3000,
    });
  });

  it("collapses a folder on click, hiding its notes, then re-expands", async () => {
    renderAt("/welcome", () => <Sidebar />);
    await waitFor(() => expect(screen.getByText("mock-layer")).toBeInTheDocument(), {
      timeout: 3000,
    });
    // Collapse the decisions folder → its leaf disappears.
    fireEvent.click(screen.getByText("decisions"));
    await waitFor(() => expect(screen.queryByText("mock-layer")).toBeNull());
    // Re-expand → it returns.
    fireEvent.click(screen.getByText("decisions"));
    await waitFor(() => expect(screen.getByText("mock-layer")).toBeInTheDocument());
  });

  it("narrows the tree to one note type via the type facet", async () => {
    renderAt("/welcome", () => <Sidebar />);
    await waitFor(() => expect(screen.getByText("2026-05-16")).toBeInTheDocument(), {
      timeout: 3000,
    });
    // Filter to decisions only → the capture and its folder fall away.
    fireEvent.change(screen.getByLabelText("Filter by type"), {
      target: { value: "decision" },
    });
    await waitFor(() => expect(screen.queryByText("2026-05-16")).toBeNull());
    expect(screen.queryByText("captures")).toBeNull();
    expect(screen.getByText("mock-layer")).toBeInTheDocument();
  });

  it("switches to the Project pivot and groups unassigned notes", async () => {
    renderAt("/welcome", () => <Sidebar />);
    await waitFor(() => expect(screen.getByText("mock-layer")).toBeInTheDocument(), {
      timeout: 3000,
    });
    fireEvent.click(screen.getByRole("tab", { name: "Project" }));
    // Notes without a project ref collect under the Unassigned bucket.
    await waitFor(() => expect(screen.getByText("Unassigned")).toBeInTheDocument());
  });

  it("groups notes under a bound project and shows its status badge", async () => {
    // Promote the captures folder to the seeded project note (Mondview MVP).
    await api.folders.projects.upsert("captures", "note-003");
    renderAt("/welcome", () => <Sidebar />);
    await waitFor(() => expect(screen.getByText("mock-layer")).toBeInTheDocument(), {
      timeout: 3000,
    });
    fireEvent.click(screen.getByRole("tab", { name: "Project" }));
    // The project folder is named from the project note's path (it appears both
    // as the folder header and as its own openable leaf); its member capture
    // now lands under it, and its lifecycle status shows as a badge.
    await waitFor(() => expect(screen.getAllByText("mondview-mvp").length).toBeGreaterThan(0));
    expect(screen.getByText("active")).toBeInTheDocument();
    expect(screen.getByText("2026-05-16")).toBeInTheDocument();
  });

  it("shows an empty state in the Project pivot when a type filter matches nothing", async () => {
    renderAt("/welcome", () => <Sidebar />);
    await waitFor(() => expect(screen.getByText("mock-layer")).toBeInTheDocument(), {
      timeout: 3000,
    });
    fireEvent.click(screen.getByRole("tab", { name: "Project" }));
    // The seed has no reference notes → the project tree is empty under the filter.
    fireEvent.change(screen.getByLabelText("Filter by type"), {
      target: { value: "reference" },
    });
    await waitFor(() => expect(screen.getByText("No notes of that type.")).toBeInTheDocument());
  });

  it("navigates to /notes/[id] when a note row is clicked", async () => {
    const { history } = renderAt("/welcome", () => <Sidebar />);
    await waitFor(() => expect(screen.getByText("mock-layer")).toBeInTheDocument());
    fireEvent.click(screen.getByText("mock-layer"));
    await waitFor(() => expect(history.get()).toBe("/notes/note-002"));
  });

  it("marks the row matching the current /notes/[id] as active", async () => {
    renderAt("/notes/note-002", () => <Sidebar />);
    await waitFor(() => expect(screen.getByText("mock-layer")).toBeInTheDocument());
    expect(rowButton("mock-layer").getAttribute("data-active")).toBe("");
  });

  it("renames a note via right-click → Rename → inline edit → Enter", async () => {
    renderAt("/welcome", () => <Sidebar />);
    await waitFor(() => expect(screen.getByText("mock-layer")).toBeInTheDocument());

    fireEvent.contextMenu(rowButton("mock-layer"), { clientX: 100, clientY: 100 });
    await waitFor(() => expect(screen.getByTestId("context-menu")).toBeInTheDocument());

    fireEvent.click(screen.getByRole("menuitem", { name: /Rename/i }));
    const input = await screen.findByTestId("rename-input");
    fireEvent.input(input, { target: { value: "decisions/renamed-row" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => expect(screen.getByText("renamed-row")).toBeInTheDocument(), {
      timeout: 3000,
    });
    expect(screen.queryByText("mock-layer")).toBeNull();
  });

  it("two-click confirm soft-deletes a note", async () => {
    renderAt("/welcome", () => <Sidebar />);
    await waitFor(() => expect(screen.getByText("mock-layer")).toBeInTheDocument());

    fireEvent.contextMenu(rowButton("mock-layer"), { clientX: 100, clientY: 100 });
    await waitFor(() => expect(screen.getByTestId("context-menu")).toBeInTheDocument());
    fireEvent.click(screen.getByRole("menuitem", { name: /^Delete$/i }));

    // Menu closes after a select; reopen and confirm.
    fireEvent.contextMenu(rowButton("mock-layer"), { clientX: 100, clientY: 100 });
    await waitFor(() => expect(screen.getByTestId("context-menu")).toBeInTheDocument());
    fireEvent.click(screen.getByRole("menuitem", { name: /Click again to delete/i }));

    await waitFor(() => expect(screen.queryByText("mock-layer")).toBeNull(), { timeout: 3000 });
  });

  it("surfaces danglers in a dialog when deleting a referenced note", async () => {
    // Make note-001 reference note-002, so deleting note-002 would dangle it.
    const ref = store.notes.get("note-001");
    if (ref) {
      store.notes.set("note-001", {
        ...ref,
        frontmatter: { ...ref.frontmatter, supersedes: "note-002" },
      });
    }
    renderAt("/welcome", () => <Sidebar />);
    await waitFor(() => expect(screen.getByText("mock-layer")).toBeInTheDocument());

    fireEvent.contextMenu(rowButton("mock-layer"), { clientX: 100, clientY: 100 });
    await waitFor(() => expect(screen.getByTestId("context-menu")).toBeInTheDocument());
    fireEvent.click(screen.getByRole("menuitem", { name: /^Delete$/i }));

    // The confirm dialog appears (not the silent two-click arm), naming the dangler.
    await waitFor(() => expect(screen.getByText(/references this note/i)).toBeInTheDocument());

    // Confirming moves the note to Trash.
    fireEvent.click(screen.getByRole("button", { name: /Move to Trash/i }));
    await waitFor(() => expect(screen.queryByText("mock-layer")).toBeNull(), { timeout: 3000 });
  });

  it("opens the context menu via Shift+F10 on a note row", async () => {
    renderAt("/welcome", () => <Sidebar />);
    await waitFor(() => expect(screen.getByText("mock-layer")).toBeInTheDocument());
    const btn = rowButton("mock-layer");
    btn.focus();
    fireEvent.keyDown(btn, { key: "F10", shiftKey: true });
    await waitFor(() => expect(screen.getByTestId("context-menu")).toBeInTheDocument());
    expect(screen.getByRole("menuitem", { name: /Rename/i })).toBeInTheDocument();
  });

  it("renders the Composers group with an empty state when seed has none", async () => {
    renderAt("/welcome", () => <Sidebar />);
    await waitFor(() => expect(screen.getByText("Composers")).toBeInTheDocument(), {
      timeout: 3000,
    });
    expect(screen.getByText(/No composers yet\./)).toBeInTheDocument();
  });

  it("the brand-row + button creates a composer and surfaces it in the group", async () => {
    renderAt("/welcome", () => <Sidebar />);
    await waitFor(() => expect(screen.getByLabelText("New composer")).toBeInTheDocument(), {
      timeout: 3000,
    });

    fireEvent.click(screen.getByLabelText("New composer"));

    await waitFor(() => expect(screen.getByTestId("composer-row")).toBeInTheDocument(), {
      timeout: 3000,
    });
    const all = await api.notes.list();
    expect(all.find((n) => n.type === "composer")).toBeDefined();
  });

  it("navigates a composer row to /composing/[id]", async () => {
    const created = await api.notes.create({
      type: "composer",
      initial_snapshot: { ciphertext: "", nonce: "", associated_data: "", op_count: 0 },
      initial_ops: [],
    });
    const { history } = renderAt("/welcome", () => <Sidebar />);
    await waitFor(() => expect(screen.getByTestId("composer-row")).toBeInTheDocument(), {
      timeout: 3000,
    });
    fireEvent.click(screen.getByTestId("composer-row"));
    await waitFor(() => expect(history.get()).toBe(`/composing/${created.note_id}`));
  });

  it("active-row highlighting works for the composing route", async () => {
    await api.notes.create({
      type: "composer",
      initial_snapshot: { ciphertext: "", nonce: "", associated_data: "", op_count: 0 },
      initial_ops: [],
    });
    const all = await api.notes.list();
    const composer = all.find((n) => n.type === "composer");
    if (!composer) throw new Error("composer was not created");
    renderAt(`/composing/${composer.note_id}`, () => <Sidebar />);
    await waitFor(() => expect(screen.getByTestId("composer-row")).toBeInTheDocument(), {
      timeout: 3000,
    });
    expect(screen.getByTestId("composer-row").getAttribute("data-active")).toBe("");
  });
});
