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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Sidebar } from "@/components/chrome/Sidebar";
import { _resetFolderSettingsStoreForTests } from "@/lib/folders/settings-store";
import { readLegacy } from "@/lib/notes/schemas";
import { _resetNotesStoreForTests } from "@/lib/notes/store";
import { sessionStore } from "@/lib/session";
import { applyBookmarks, applyExpandedFolders } from "@/lib/theme";
import { transport } from "@/lib/transport";
import { install, store } from "../../../support/fake-engine";
import { lockForTest, unlockForTest } from "../../../support/unlock";

// These panels carry desktop-only actions (revealing a file on disk, pulling
// from the relay) that the web build folds away. The suite drives them over
// the IPC fake engine, so it renders the desktop variant.
vi.mock("@/lib/platform", () => ({ IS_DESKTOP: true }));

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

beforeEach(async () => {
  sessionStore.signOut();
  install();
  _resetNotesStoreForTests();
  _resetFolderSettingsStoreForTests();
  // The explorer defaults to collapsed folders; most tests interact with
  // leaves, so seed the persisted open set with the seed vault's folders.
  applyExpandedFolders(new Set(["captures", "decisions", "projects"]));
  // Bookmarks are persisted per-device prefs, so they survive into the next
  // suite unless cleared here.
  applyBookmarks([]);
  await unlockForTest();
});

afterEach(() => {
  sessionStore.signOut();
  lockForTest();
});

/** Find the closest `[data-active]`-bearing button for a row's label. */
function rowButton(label: string): HTMLButtonElement {
  return screen.getByText(label).closest("button") as HTMLButtonElement;
}

describe("Sidebar", () => {
  it("renders the real folder tree (folders-first, the only spatial view)", async () => {
    renderAt("/welcome", () => <Sidebar />);
    // Top-level folders derived from the seed note paths.
    await waitFor(() => expect(screen.getByText("decisions")).toBeInTheDocument(), {
      timeout: 3000,
    });
    expect(screen.getByText("captures")).toBeInTheDocument();
    expect(screen.getByText("projects")).toBeInTheDocument();
    // Folders seeded open → leaves are visible without a click.
    expect(screen.getByText("mock-layer")).toBeInTheDocument();
    expect(screen.getByText("2026-05-16")).toBeInTheDocument();
    // No pivot anywhere (folders-only).
    expect(screen.queryByRole("tab", { name: "Project" })).toBeNull();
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

  it("narrows the tree to one note type via the filter popover", async () => {
    renderAt("/welcome", () => <Sidebar />);
    await waitFor(() => expect(screen.getByText("2026-05-16")).toBeInTheDocument(), {
      timeout: 3000,
    });
    // Open the styled filter popover and check "Decision" → the capture and its
    // folder fall away; the decision stays.
    fireEvent.click(screen.getByLabelText("Filter by type"));
    await waitFor(() => expect(screen.getByTestId("context-menu")).toBeInTheDocument());
    fireEvent.click(screen.getByRole("menuitem", { name: /^Decision$/ }));
    await waitFor(() => expect(screen.queryByText("2026-05-16")).toBeNull());
    expect(screen.queryByText("captures")).toBeNull();
    expect(screen.getByText("mock-layer")).toBeInTheDocument();
  });

  it("shows an empty state when a type filter matches nothing", async () => {
    renderAt("/welcome", () => <Sidebar />);
    await waitFor(() => expect(screen.getByText("mock-layer")).toBeInTheDocument(), {
      timeout: 3000,
    });
    // The seed has no reference notes → filtering to Reference empties the tree.
    fireEvent.click(screen.getByLabelText("Filter by type"));
    await waitFor(() => expect(screen.getByTestId("context-menu")).toBeInTheDocument());
    fireEvent.click(screen.getByRole("menuitem", { name: /^Reference$/ }));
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

  it("converts a note to a composer from the row menu without losing frontmatter", async () => {
    // mock-layer is a decision with frontmatter; converting it to a composer
    // must persist the type change and preserve its fields (no data loss).
    const before = (await transport.notes.list()).find((n) => n.note_id === "note-002");
    const beforeFm = before?.frontmatter ?? {};
    expect(Object.keys(beforeFm).length).toBeGreaterThan(0);

    const { history } = renderAt("/welcome", () => <Sidebar />);
    await waitFor(() => expect(screen.getByText("mock-layer")).toBeInTheDocument());

    fireEvent.contextMenu(rowButton("mock-layer"), { clientX: 100, clientY: 100 });
    await waitFor(() => expect(screen.getByTestId("context-menu")).toBeInTheDocument());
    fireEvent.click(screen.getByRole("menuitem", { name: /Convert to composer/i }));

    await waitFor(() => expect(history.get()).toBe("/composing/note-002"), { timeout: 3000 });
    const after = (await transport.notes.list()).find((n) => n.note_id === "note-002");
    expect(after?.type).toBe("composer");
    // Every original field survives, either still declared by the composer
    // schema or parked under `_legacy`. Composer used to have NO schema, so
    // foreign fields stayed at top level by accident; now that agents can
    // propose composers it has one, and a type change parks what the new
    // schema does not declare -- the same contract as every other conversion.
    // Preserved, not dropped, is the promise; top-level was never the promise.
    const legacy = readLegacy(after?.frontmatter ?? {});
    for (const [k, v] of Object.entries(beforeFm)) {
      if (k === "type") continue;
      const kept = after?.frontmatter[k] ?? legacy[k];
      expect(kept, `${k} must survive the conversion`).toEqual(v);
    }
  });

  it("one-click 'Move to trash' soft-deletes an unreferenced note", async () => {
    renderAt("/welcome", () => <Sidebar />);
    await waitFor(() => expect(screen.getByText("mock-layer")).toBeInTheDocument());

    // mock-layer has no inbound refs, so a single click trashes it (no confirm).
    fireEvent.contextMenu(rowButton("mock-layer"), { clientX: 100, clientY: 100 });
    await waitFor(() => expect(screen.getByTestId("context-menu")).toBeInTheDocument());
    fireEvent.click(screen.getByRole("menuitem", { name: /Move to trash/i }));

    await waitFor(() => expect(screen.queryByText("mock-layer")).toBeNull(), { timeout: 3000 });
  });

  it("navigates home when the note you are viewing is deleted", async () => {
    // Viewing the note that is about to be trashed. Leaving the user here
    // leaves a live editor over a file in the trash: still typeable, and the
    // next save targets a deleted note.
    const { history } = renderAt("/notes/note-002", () => <Sidebar />);
    await waitFor(() => expect(screen.getByText("mock-layer")).toBeInTheDocument());

    fireEvent.contextMenu(rowButton("mock-layer"), { clientX: 100, clientY: 100 });
    await waitFor(() => expect(screen.getByTestId("context-menu")).toBeInTheDocument());
    fireEvent.click(screen.getByRole("menuitem", { name: /Move to trash/i }));

    await waitFor(() => expect(history.get()).toBe("/"), { timeout: 3000 });
  });

  it("stays put when a note you are not viewing is deleted", async () => {
    // The counterpart: navigating away from an unrelated delete would be its
    // own bug, yanking the user out of what they were reading.
    const { history } = renderAt("/notes/note-001", () => <Sidebar />);
    await waitFor(() => expect(screen.getByText("mock-layer")).toBeInTheDocument());

    fireEvent.contextMenu(rowButton("mock-layer"), { clientX: 100, clientY: 100 });
    await waitFor(() => expect(screen.getByTestId("context-menu")).toBeInTheDocument());
    fireEvent.click(screen.getByRole("menuitem", { name: /Move to trash/i }));

    await waitFor(() => expect(screen.queryByText("mock-layer")).toBeNull(), { timeout: 3000 });
    expect(history.get()).toBe("/notes/note-001");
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
    fireEvent.click(screen.getByRole("menuitem", { name: /Move to trash/i }));

    // A referenced note opens the confirm dialog naming the dangler, rather
    // than going straight to trash.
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

  it("the + create menu creates a composer and navigates to it", async () => {
    const { history } = renderAt("/welcome", () => <Sidebar />);
    await waitFor(() => expect(screen.getByTestId("create-button")).toBeInTheDocument(), {
      timeout: 3000,
    });
    fireEvent.click(screen.getByTestId("create-button"));
    await waitFor(() => expect(screen.getByTestId("context-menu")).toBeInTheDocument());
    fireEvent.click(screen.getByRole("menuitem", { name: "New composer" }));

    await waitFor(() => expect(history.get()).toMatch(/^\/composing\//), { timeout: 3000 });
    const all = await transport.notes.list();
    expect(all.find((n) => n.type === "composer")).toBeDefined();
  });

  it("renders a composer inline in the tree and navigates it to /composing/[id]", async () => {
    const created = await transport.notes.createNote({ type: "composer", body: null });
    await transport.notes.updateMetadata(created.note_id, { path: "composers/my-prompt" });
    // The composer's folder isn't in the seeded open set — add it (the inline
    // render + navigation is what's under test, not expansion).
    applyExpandedFolders(new Set(["captures", "decisions", "projects", "composers"]));
    const { history } = renderAt("/welcome", () => <Sidebar />);
    await waitFor(() => expect(screen.getByText("my-prompt")).toBeInTheDocument(), {
      timeout: 3000,
    });
    fireEvent.click(screen.getByText("my-prompt"));
    await waitFor(() => expect(history.get()).toBe(`/composing/${created.note_id}`));
  });

  it("active-row highlighting works for a composer on the composing route", async () => {
    const created = await transport.notes.createNote({ type: "composer", body: null });
    await transport.notes.updateMetadata(created.note_id, { path: "composers/active-one" });
    renderAt(`/composing/${created.note_id}`, () => <Sidebar />);
    await waitFor(() => expect(screen.getByText("active-one")).toBeInTheDocument(), {
      timeout: 3000,
    });
    expect(rowButton("active-one").getAttribute("data-active")).toBe("");
  });

  it("shows a trashed note in the bin (header Trash) and restores it", async () => {
    // Soft-delete a seeded note so it lands in trash.
    const n = store.notes.get("note-002");
    if (n) store.notes.set("note-002", { ...n, deleted_at: "2026-06-20T00:00:00Z" });

    renderAt("/welcome", () => <Sidebar />);
    await waitFor(() => expect(screen.getByTestId("trash-toggle")).toBeInTheDocument(), {
      timeout: 3000,
    });
    // Trashed note is gone from the live tree.
    expect(screen.queryByText("mock-layer")).toBeNull();

    // Open the trash bin via the header Trash icon → the trashed NOTE appears
    // (this is the wiring the bug broke: notes never reached the bin).
    fireEvent.click(screen.getByTestId("trash-toggle"));
    await waitFor(() => expect(screen.getByText("mock-layer")).toBeInTheDocument());

    // Restore → it leaves the bin and the note is live again.
    fireEvent.click(screen.getByRole("button", { name: /Restore mock-layer/i }));
    await waitFor(() => expect(screen.queryByText("mock-layer")).toBeNull(), { timeout: 3000 });
    const after = (await transport.notes.list()).find((x) => x.note_id === "note-002");
    expect(after?.deleted_at ?? null).toBeNull();
  });

  it("restoring a note from a trashed folder unfiles it (no folder resurrection)", async () => {
    // note-002 is decisions/mock-layer. Delete the whole "decisions" folder:
    // trashes the folder marker and cascades mock-layer to the bin.
    await transport.folders.dirs.delete("decisions");

    renderAt("/welcome", () => <Sidebar />);
    await waitFor(() => expect(screen.getByTestId("trash-toggle")).toBeInTheDocument(), {
      timeout: 3000,
    });
    fireEvent.click(screen.getByTestId("trash-toggle"));
    await waitFor(() => expect(screen.getByText("mock-layer")).toBeInTheDocument());

    // Restore the single note. Its folder was trashed too, so it must NOT
    // resurrect "decisions" — the note returns to Unfiled, keeping its name.
    fireEvent.click(screen.getByRole("button", { name: /Restore mock-layer/i }));
    await waitFor(async () => {
      const n = (await transport.notes.list()).find((x) => x.note_id === "note-002");
      expect(n?.deleted_at ?? null).toBeNull();
      expect(n?.path).toBe("mock-layer");
    });
    // The deleted folder stays trashed (not pulled back into the live tree).
    const folders = await transport.folders.dirs.list({ include_deleted: true });
    expect(folders.find((f) => f.folder_path === "decisions")?.deleted_at).toBeTruthy();
  });

  /* ── 04c: right-click create ── */

  it("right-clicking a folder offers New note/composer/folder and creates inside it", async () => {
    renderAt("/welcome", () => <Sidebar />);
    await waitFor(() => expect(screen.getByText("decisions")).toBeInTheDocument(), {
      timeout: 3000,
    });

    fireEvent.contextMenu(screen.getByText("decisions"), { clientX: 50, clientY: 50 });
    await waitFor(() => expect(screen.getByTestId("context-menu")).toBeInTheDocument());
    // Create items appear on the folder menu.
    expect(screen.getByRole("menuitem", { name: "New note" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "New composer" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "New folder" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: /Move to trash/i })).toBeInTheDocument();

    // New note from a folder creates INSIDE it (path prefixed by the folder).
    fireEvent.click(screen.getByRole("menuitem", { name: "New note" }));
    await waitFor(
      async () => {
        const all = await transport.notes.list();
        const created = all.find((n) => n.path?.startsWith("decisions/") && n.type === "capture");
        expect(created).toBeDefined();
      },
      { timeout: 3000 },
    );
  });

  it("'Trust this folder' from the folder menu persists via the settings API", async () => {
    // Trust has a prerequisite now: an agent that cannot read a folder cannot
    // propose into it, so auto-accept there could never fire.
    await transport.folders.settings.setAgentReadable("decisions", true);
    renderAt("/welcome", () => <Sidebar />);
    await waitFor(() => expect(screen.getByText("decisions")).toBeInTheDocument(), {
      timeout: 3000,
    });

    fireEvent.contextMenu(screen.getByText("decisions"), { clientX: 50, clientY: 50 });
    await waitFor(() => expect(screen.getByTestId("context-menu")).toBeInTheDocument());
    fireEvent.click(screen.getByRole("menuitem", { name: "Trust this folder" }));

    await waitFor(async () =>
      expect(await transport.folders.settings.list()).toEqual([
        { folder_path: "decisions", auto_accept: true, agent_readable: true, kind: "folder" },
      ]),
    );

    // Re-opening the menu now offers Untrust.
    fireEvent.contextMenu(screen.getByText("decisions"), { clientX: 50, clientY: 50 });
    await waitFor(() =>
      expect(screen.getByRole("menuitem", { name: "Untrust folder" })).toBeInTheDocument(),
    );
  });

  it("refuses to offer Trust on a folder agents cannot read", async () => {
    renderAt("/welcome", () => <Sidebar />);
    await waitFor(() => expect(screen.getByText("decisions")).toBeInTheDocument(), {
      timeout: 3000,
    });

    fireEvent.contextMenu(screen.getByText("decisions"), { clientX: 50, clientY: 50 });
    await waitFor(() => expect(screen.getByTestId("context-menu")).toBeInTheDocument());

    // Disabled rather than absent: the action still needs to be findable, so a
    // user can see that trust exists and why it is not available yet.
    expect(screen.getByRole("menuitem", { name: "Trust this folder" })).toBeDisabled();
  });

  it("'Share with agents' persists, and the row is then marked", async () => {
    renderAt("/welcome", () => <Sidebar />);
    await waitFor(() => expect(screen.getByText("decisions")).toBeInTheDocument(), {
      timeout: 3000,
    });

    fireEvent.contextMenu(screen.getByText("decisions"), { clientX: 50, clientY: 50 });
    await waitFor(() => expect(screen.getByTestId("context-menu")).toBeInTheDocument());
    fireEvent.click(screen.getByRole("menuitem", { name: "Share with agents" }));

    await waitFor(async () =>
      expect(await transport.folders.settings.list()).toEqual([
        { folder_path: "decisions", auto_accept: false, agent_readable: true, kind: "folder" },
      ]),
    );

    // Visible in the tree, so the state is something the user can see rather
    // than remember.
    await waitFor(() =>
      expect(screen.getByRole("img", { name: "Shared with agents" })).toBeInTheDocument(),
    );
  });

  it("stops sharing a folder that no ancestor shares by clearing its opinion", async () => {
    await transport.folders.settings.setAgentReadable("decisions", true);
    renderAt("/welcome", () => <Sidebar />);
    await waitFor(() => expect(screen.getByText("decisions")).toBeInTheDocument(), {
      timeout: 3000,
    });

    fireEvent.contextMenu(screen.getByText("decisions"), { clientX: 50, clientY: 50 });
    await waitFor(() => expect(screen.getByTestId("context-menu")).toBeInTheDocument());
    fireEvent.click(screen.getByRole("menuitem", { name: "Stop sharing with agents" }));

    // Cleared, not withheld: nothing above it shares the folder, so a withhold
    // rule would sit there doing nothing.
    await waitFor(async () => {
      const listed = await transport.folders.settings.list();
      expect(listed[0]?.agent_readable).toBeNull();
    });
  });

  it("right-clicking a note offers create items that create as a sibling", async () => {
    renderAt("/welcome", () => <Sidebar />);
    await waitFor(() => expect(screen.getByText("mock-layer")).toBeInTheDocument(), {
      timeout: 3000,
    });

    fireEvent.contextMenu(rowButton("mock-layer"), { clientX: 100, clientY: 100 });
    await waitFor(() => expect(screen.getByTestId("context-menu")).toBeInTheDocument());
    expect(screen.getByRole("menuitem", { name: "New note" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: /Rename/i })).toBeInTheDocument();

    // New note from a note row creates as a SIBLING (same parent: decisions).
    fireEvent.click(screen.getByRole("menuitem", { name: "New note" }));
    await waitFor(
      async () => {
        const all = await transport.notes.list();
        const created = all.find(
          (n) =>
            n.path?.startsWith("decisions/") &&
            n.path !== "decisions/mock-layer" &&
            n.type === "capture",
        );
        expect(created).toBeDefined();
      },
      { timeout: 3000 },
    );
  });

  it("right-clicking empty explorer space opens the create menu at root", async () => {
    renderAt("/welcome", () => <Sidebar />);
    await waitFor(() => expect(screen.getByText("mock-layer")).toBeInTheDocument(), {
      timeout: 3000,
    });

    // Right-click the scroll container background (target = currentTarget).
    const scroll = screen.getByTestId("sidebar-scroll");
    fireEvent.contextMenu(scroll, { clientX: 10, clientY: 200 });
    await waitFor(() => expect(screen.getByTestId("context-menu")).toBeInTheDocument());
    expect(screen.getByRole("menuitem", { name: "New note" })).toBeInTheDocument();

    // New folder from empty-space creates at root.
    fireEvent.click(screen.getByRole("menuitem", { name: "New folder" }));
    await waitFor(() => expect(screen.getByTestId("new-folder-input")).toBeInTheDocument());
  });

  /* ── 04c: inline folder creation (no window.prompt) ── */

  it("creates a folder inline: type a name + Enter commits, no browser prompt", async () => {
    const promptSpy = vi.spyOn(window, "prompt");
    renderAt("/welcome", () => <Sidebar />);
    await waitFor(() => expect(screen.getByTestId("create-button")).toBeInTheDocument(), {
      timeout: 3000,
    });

    fireEvent.click(screen.getByTestId("create-button"));
    await waitFor(() => expect(screen.getByTestId("context-menu")).toBeInTheDocument());
    fireEvent.click(screen.getByRole("menuitem", { name: "New folder" }));

    const input = await screen.findByTestId("new-folder-input");
    expect(input).toBeInTheDocument();
    expect((input as HTMLInputElement).value).toBe("untitled");
    fireEvent.input(input, { target: { value: "from-inline" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(
      async () => {
        const folders = await transport.folders.dirs.list();
        expect(folders.find((f) => f.folder_path === "from-inline")).toBeDefined();
      },
      { timeout: 3000 },
    );
    expect(promptSpy).not.toHaveBeenCalled();
    promptSpy.mockRestore();
  });

  it("Escape cancels inline folder creation and creates nothing", async () => {
    const before = (await transport.folders.dirs.list()).length;
    renderAt("/welcome", () => <Sidebar />);
    await waitFor(() => expect(screen.getByTestId("create-button")).toBeInTheDocument(), {
      timeout: 3000,
    });

    fireEvent.click(screen.getByTestId("create-button"));
    await waitFor(() => expect(screen.getByTestId("context-menu")).toBeInTheDocument());
    fireEvent.click(screen.getByRole("menuitem", { name: "New folder" }));
    const input = await screen.findByTestId("new-folder-input");
    fireEvent.keyDown(input, { key: "Escape" });

    await waitFor(() => expect(screen.queryByTestId("new-folder-input")).toBeNull());
    const after = (await transport.folders.dirs.list()).length;
    expect(after).toBe(before); // nothing created
  });

  /* ── 04c: drag-and-drop / paste-move reorg ── */

  /* ── Move to… ─────────────────────────────────────────────────────────────
   *
   * Replaces Cut/Paste, which only ever worked on folders: Cut on a note put
   * something in a clipboard that only the folder paste-move read, so the note
   * menu's Cut item did nothing at all.
   */

  it("moves a note into a folder through the picker", async () => {
    renderAt("/welcome", () => <Sidebar />);
    await waitFor(() => expect(screen.getByText("mock-layer")).toBeInTheDocument(), {
      timeout: 3000,
    });

    fireEvent.contextMenu(rowButton("mock-layer"), { clientX: 100, clientY: 100 });
    await waitFor(() => expect(screen.getByTestId("context-menu")).toBeInTheDocument());
    fireEvent.click(screen.getByRole("menuitem", { name: "Move to…" }));

    await waitFor(() => expect(screen.getByTestId("move-to-query")).toBeInTheDocument());
    fireEvent.click(screen.getByTestId("move-to-option-captures"));

    await waitFor(
      async () => {
        const n = (await transport.notes.list()).find((x) => x.note_id === "note-002");
        expect(n?.path).toBe("captures/mock-layer");
      },
      { timeout: 3000 },
    );
  });

  it("unfiles a note by picking the vault root", async () => {
    renderAt("/welcome", () => <Sidebar />);
    await waitFor(() => expect(screen.getByText("mock-layer")).toBeInTheDocument(), {
      timeout: 3000,
    });

    fireEvent.contextMenu(rowButton("mock-layer"), { clientX: 100, clientY: 100 });
    await waitFor(() => expect(screen.getByTestId("context-menu")).toBeInTheDocument());
    fireEvent.click(screen.getByRole("menuitem", { name: "Move to…" }));

    await waitFor(() => expect(screen.getByTestId("move-to-query")).toBeInTheDocument());
    fireEvent.click(screen.getByTestId("move-to-option-__root__"));

    await waitFor(
      async () => {
        const n = (await transport.notes.list()).find((x) => x.note_id === "note-002");
        expect(n?.path).toBe("mock-layer");
      },
      { timeout: 3000 },
    );
  });

  it("moving a folder rewrites descendant note paths and moves the marker", async () => {
    const extra = await transport.notes.createNote({ type: "decision", body: null });
    await transport.notes.updateMetadata(extra.note_id, { path: "decisions/child-note" });

    renderAt("/welcome", () => <Sidebar />);
    await waitFor(() => expect(screen.getByText("decisions")).toBeInTheDocument(), {
      timeout: 3000,
    });

    fireEvent.contextMenu(screen.getByText("decisions"), { clientX: 50, clientY: 50 });
    await waitFor(() => expect(screen.getByTestId("context-menu")).toBeInTheDocument());
    fireEvent.click(screen.getByRole("menuitem", { name: "Move to…" }));

    await waitFor(() => expect(screen.getByTestId("move-to-query")).toBeInTheDocument());
    fireEvent.click(screen.getByTestId("move-to-option-captures"));

    await waitFor(
      async () => {
        const all = await transport.notes.list();
        expect(all.find((n) => n.note_id === "note-002")?.path).toBe(
          "captures/decisions/mock-layer",
        );
        expect(all.find((n) => n.note_id === extra.note_id)?.path).toBe(
          "captures/decisions/child-note",
        );
      },
      { timeout: 3000 },
    );

    const folders = await transport.folders.dirs.list();
    expect(folders.find((f) => f.folder_path === "captures/decisions")).toBeDefined();
    expect(folders.find((f) => f.folder_path === "decisions")).toBeUndefined();
  });

  it("does not offer a folder its own subtree as a destination", async () => {
    await transport.folders.dirs.create("decisions/sub");

    renderAt("/welcome", () => <Sidebar />);
    await waitFor(() => expect(screen.getByText("decisions")).toBeInTheDocument(), {
      timeout: 3000,
    });

    fireEvent.contextMenu(screen.getByText("decisions"), { clientX: 50, clientY: 50 });
    await waitFor(() => expect(screen.getByTestId("context-menu")).toBeInTheDocument());
    fireEvent.click(screen.getByRole("menuitem", { name: "Move to…" }));

    await waitFor(() => expect(screen.getByTestId("move-to-query")).toBeInTheDocument());
    // A folder moved inside itself would contain its own parent, so neither it
    // nor its descendants are offered at all -- better than offering a choice
    // that then refuses.
    expect(screen.queryByTestId("move-to-option-decisions")).not.toBeInTheDocument();
    expect(screen.queryByTestId("move-to-option-decisions/sub")).not.toBeInTheDocument();
    expect(screen.getByTestId("move-to-option-captures")).toBeInTheDocument();
  });

  it("bookmarks a note, lists it, and removes it again", async () => {
    renderAt("/welcome", () => <Sidebar />);
    await waitFor(() => expect(screen.getByText("mock-layer")).toBeInTheDocument(), {
      timeout: 3000,
    });
    expect(screen.queryByTestId("bookmarks-section")).not.toBeInTheDocument();

    fireEvent.contextMenu(rowButton("mock-layer"), { clientX: 100, clientY: 100 });
    await waitFor(() => expect(screen.getByTestId("context-menu")).toBeInTheDocument());
    fireEvent.click(screen.getByRole("menuitem", { name: "Bookmark" }));

    await waitFor(() => expect(screen.getByTestId("bookmarks-section")).toBeInTheDocument());
    expect(screen.getByTestId("bookmark-note:note-002")).toBeInTheDocument();

    // Remove from the row itself, and the empty section disappears rather than
    // leaving a labelled void.
    fireEvent.click(screen.getByRole("button", { name: /Remove bookmark mock-layer/i }));
    await waitFor(() => expect(screen.queryByTestId("bookmarks-section")).not.toBeInTheDocument());
  });

  it("reveals a note's folder in the system file manager", async () => {
    renderAt("/welcome", () => <Sidebar />);
    await waitFor(() => expect(screen.getByText("mock-layer")).toBeInTheDocument(), {
      timeout: 3000,
    });

    fireEvent.contextMenu(rowButton("mock-layer"), { clientX: 100, clientY: 100 });
    await waitFor(() => expect(screen.getByTestId("context-menu")).toBeInTheDocument());
    fireEvent.click(screen.getByRole("menuitem", { name: "Show in system explorer" }));

    await waitFor(() =>
      expect(store.revealed).toContainEqual({ path: "decisions/mock-layer", isFolder: false }),
    );
  });

  it("scopes the sidebar search to a folder, and says so", async () => {
    renderAt("/welcome", () => <Sidebar />);
    await waitFor(() => expect(screen.getByText("captures")).toBeInTheDocument(), {
      timeout: 3000,
    });

    fireEvent.contextMenu(screen.getByText("captures"), { clientX: 50, clientY: 50 });
    await waitFor(() => expect(screen.getByTestId("context-menu")).toBeInTheDocument());
    fireEvent.click(screen.getByRole("menuitem", { name: "Search in folder" }));

    // A scope you cannot see is a scope that makes search look broken.
    await waitFor(() => expect(screen.getByTestId("search-scope")).toHaveTextContent("captures"));
  });
});

describe("Sidebar — folder expansion default + persistence", () => {
  beforeEach(async () => {
    sessionStore.signOut();
    install();
    _resetNotesStoreForTests();
    // This suite exercises the cold default: no persisted open set.
    applyExpandedFolders(new Set());
    await unlockForTest();
  });

  function persistedOpen(): ReadonlyArray<string> {
    const raw = localStorage.getItem("mv-ui");
    return raw ? ((JSON.parse(raw).expandedFolders as string[]) ?? []) : [];
  }

  it("opens with every folder collapsed (the calm default)", async () => {
    renderAt("/welcome", () => <Sidebar />);
    await waitFor(() => expect(screen.getByText("decisions")).toBeInTheDocument(), {
      timeout: 3000,
    });
    // The folders render; their leaves stay hidden until opened.
    expect(screen.getByText("captures")).toBeInTheDocument();
    expect(screen.queryByText("mock-layer")).toBeNull();
    expect(screen.queryByText("2026-05-16")).toBeNull();
  });

  it("opening a folder persists it; the set survives a fresh render", async () => {
    const { unmount } = renderAt("/welcome", () => <Sidebar />);
    await waitFor(() => expect(screen.getByText("decisions")).toBeInTheDocument(), {
      timeout: 3000,
    });
    expect(persistedOpen()).toEqual([]);

    fireEvent.click(screen.getByText("decisions"));
    await waitFor(() => expect(screen.getByText("mock-layer")).toBeInTheDocument());
    expect(persistedOpen()).toEqual(["decisions"]);

    // A fresh mount (an app relaunch) restores the open folder.
    unmount();
    renderAt("/welcome", () => <Sidebar />);
    await waitFor(() => expect(screen.getByText("mock-layer")).toBeInTheDocument(), {
      timeout: 3000,
    });
    // The other folders stay collapsed.
    expect(screen.queryByText("2026-05-16")).toBeNull();
  });

  it("opening a note reveals its folder chain (launch never hides where you are)", async () => {
    // Route straight at a note the way a restored session does.
    renderAt("/notes/note-002", () => <Sidebar />);
    await waitFor(() => expect(screen.getByText("mock-layer")).toBeInTheDocument(), {
      timeout: 3000,
    });
    // The revealed chain was persisted too.
    expect(persistedOpen()).toContain("decisions");
  });
});

/**
 * Per-note sharing and trust.
 *
 * The folder-level versions of these are covered above; what is new here is
 * that a single note is now a thing a rule can be attached to, and the two
 * cases a user actually hits are the two directions: getting one note out of a
 * private folder, and holding one note back inside a shared one.
 */
describe("Sidebar per-note sharing", () => {
  it("shares one note without sharing its folder, and marks the row", async () => {
    renderAt("/welcome", () => <Sidebar />);
    await waitFor(() => expect(screen.getByText("mock-layer")).toBeInTheDocument(), {
      timeout: 3000,
    });

    fireEvent.contextMenu(screen.getByText("mock-layer"), { clientX: 50, clientY: 50 });
    await waitFor(() => expect(screen.getByTestId("context-menu")).toBeInTheDocument());
    fireEvent.click(screen.getByRole("menuitem", { name: "Share this note with agents" }));

    await waitFor(async () =>
      expect(await transport.folders.settings.list()).toEqual([
        {
          folder_path: "decisions/mock-layer",
          auto_accept: false,
          agent_readable: true,
          // A file rule, so it reaches this note and nothing else.
          kind: "file",
        },
      ]),
    );

    await waitFor(() =>
      expect(screen.getByRole("img", { name: "Shared with agents" })).toBeInTheDocument(),
    );
    // The folder it sits in is untouched: sharing one note is not sharing a
    // folder, which is the entire point of the feature.
    expect(screen.getAllByRole("img", { name: "Shared with agents" })).toHaveLength(1);
  });

  it("withholds rather than clears when unsharing a note inside a shared folder", async () => {
    await transport.folders.settings.setAgentReadable("decisions", true);
    renderAt("/welcome", () => <Sidebar />);
    await waitFor(() => expect(screen.getByText("mock-layer")).toBeInTheDocument(), {
      timeout: 3000,
    });

    fireEvent.contextMenu(screen.getByText("mock-layer"), { clientX: 50, clientY: 50 });
    await waitFor(() => expect(screen.getByTestId("context-menu")).toBeInTheDocument());
    // The note is readable through its folder, so the menu offers to stop.
    fireEvent.click(screen.getByRole("menuitem", { name: "Stop sharing this note" }));

    // Withheld, not cleared. Clearing would leave it readable through the
    // folder and the control would appear to have done nothing.
    await waitFor(async () => {
      const listed = await transport.folders.settings.list();
      const own = listed.find((s) => s.folder_path === "decisions/mock-layer");
      expect(own?.agent_readable).toBe(false);
      expect(own?.kind).toBe("file");
    });
    await waitFor(() =>
      expect(screen.getByRole("img", { name: "Held back from agents" })).toBeInTheDocument(),
    );
  });

  it("refuses to offer Trust on a note agents cannot read", async () => {
    renderAt("/welcome", () => <Sidebar />);
    await waitFor(() => expect(screen.getByText("mock-layer")).toBeInTheDocument(), {
      timeout: 3000,
    });

    fireEvent.contextMenu(screen.getByText("mock-layer"), { clientX: 50, clientY: 50 });
    await waitFor(() => expect(screen.getByTestId("context-menu")).toBeInTheDocument());
    expect(screen.getByRole("menuitem", { name: "Trust this note" })).toBeDisabled();
  });

  it("trusts a shared note and marks the row with the trust badge too", async () => {
    await transport.folders.settings.setAgentReadable("decisions/mock-layer", true, "file");
    renderAt("/welcome", () => <Sidebar />);
    await waitFor(() => expect(screen.getByText("mock-layer")).toBeInTheDocument(), {
      timeout: 3000,
    });

    fireEvent.contextMenu(screen.getByText("mock-layer"), { clientX: 50, clientY: 50 });
    await waitFor(() => expect(screen.getByTestId("context-menu")).toBeInTheDocument());
    fireEvent.click(screen.getByRole("menuitem", { name: "Trust this note" }));

    await waitFor(async () => {
      const listed = await transport.folders.settings.list();
      expect(listed[0]?.auto_accept).toBe(true);
      expect(listed[0]?.kind).toBe("file");
    });

    // Both badges, because sharing and trust are independent decisions and a
    // row that is both has to say so.
    await waitFor(() =>
      expect(
        screen.getByRole("img", { name: "Trusted: agent edits here skip review" }),
      ).toBeInTheDocument(),
    );
    expect(screen.getByRole("img", { name: "Shared with agents" })).toBeInTheDocument();
  });
});
