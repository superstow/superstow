/**
 * Integration test: render NoteReadView against the seeded fake transport and
 * exercise the error paths the surface handles.
 */

import { MemoryRouter, Route } from "@solidjs/router";
import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import type { JSX } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { RouteErrorBoundary } from "@/components/chrome/RouteErrorBoundary";
import { NoteReadView } from "@/components/notes/NoteReadView";
import { ApiErrorResponse } from "@/lib/api/errors";
import { EnvelopeError } from "@/lib/crypto";
import { _resetNotesStoreForTests, refetchNotes } from "@/lib/notes/store";
import { sessionStore } from "@/lib/session";
import { transport } from "@/lib/transport";
import { seed, store } from "../../../support/fake-transport";
import { lockForTest, unlockForTest } from "../../../support/unlock";
import { createWorkspaceUi, layoutParent, renderWithUi } from "../../../support/workspace-ui";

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

  it("shows an embedded note's text inline, and saves the embed as written", async () => {
    await unlockForTest();
    await transport.notes.createNote({ body: "# Goals\n\nShip the embed.", path: "Plan" });
    const host = await transport.notes.createNote({ body: "Before\n\n![[Plan]]", path: "Host" });
    renderView(() => <NoteReadView noteId={host.note_id} />);
    await waitFor(() => expect(screen.getByText("Ship the embed.")).toBeInTheDocument(), {
      timeout: 3000,
    });
    const frame = screen.getByText("Ship the embed.").closest(".mv-embed-node");
    expect(frame?.getAttribute("contenteditable")).toBe("false");
    expect(frame?.querySelector("[data-embed-open]")?.textContent).toBe("Plan");
    expect((await transport.notes.readBody(host.note_id)).body).toBe("Before\n\n![[Plan]]");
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

  it("shows the unreadable-note state, with its code, for a body that will not decrypt", async () => {
    await unlockForTest();
    // The class the crypto layer really throws.
    const read = vi
      .spyOn(transport.notes, "readBody")
      .mockRejectedValue(new EnvelopeError("decrypt_failed", "decrypt_failed"));
    onTestFinished(() => read.mockRestore());
    renderView(() => <NoteReadView noteId="note-001" />);
    await waitFor(
      () => expect(screen.getByText("Could not decrypt this note.")).toBeInTheDocument(),
      { timeout: 3000 },
    );
    expect(screen.getByText("code: crypto.decrypt_failed")).toBeInTheDocument();
    expect(screen.queryByText(/Couldn't load this note/)).toBeNull();
  });

  it("keeps the open note when a background refetch of the notes list fails", async () => {
    await unlockForTest();
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    onTestFinished(() => quiet.mockRestore());
    renderView(() => (
      <RouteErrorBoundary>
        <NoteReadView noteId="note-001" />
      </RouteErrorBoundary>
    ));
    await waitFor(() => expect(screen.getByText(/First capture body/)).toBeInTheDocument(), {
      timeout: 3000,
    });

    const list = vi
      .spyOn(transport.notes, "list")
      .mockRejectedValue(new ApiErrorResponse(502, { code: "server_error", message: "deploying" }));
    onTestFinished(() => list.mockRestore());
    refetchNotes();
    await waitFor(() => expect(list).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(screen.queryByText("This page stopped working.")).toBeNull();
    expect(screen.getByText(/First capture body/)).toBeInTheDocument();
  });

  it("does not rename a note while the list that says where it lives has failed", async () => {
    await unlockForTest();
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    onTestFinished(() => quiet.mockRestore());
    const list = vi
      .spyOn(transport.notes, "list")
      .mockRejectedValue(new ApiErrorResponse(502, { code: "server_error", message: "deploying" }));
    onTestFinished(() => list.mockRestore());
    const update = vi.spyOn(transport.notes, "updateMetadata");
    onTestFinished(() => update.mockRestore());
    renderView(() => (
      <RouteErrorBoundary>
        <NoteReadView noteId="note-001" />
      </RouteErrorBoundary>
    ));
    await waitFor(() => expect(screen.getByText(/First capture body/)).toBeInTheDocument(), {
      timeout: 3000,
    });
    const rename = (name: string) => {
      const title = document.querySelector("input") as HTMLInputElement;
      fireEvent.focus(title);
      fireEvent.input(title, { target: { value: name } });
      fireEvent.blur(title);
    };

    rename("Renamed");
    expect(update).not.toHaveBeenCalled();
    expect((document.querySelector("input") as HTMLInputElement).value).toBe("");

    // Once the list is back the note's folder is known, and the rename keeps it.
    list.mockRestore();
    refetchNotes();
    await waitFor(() => expect(screen.getByTestId("note-breadcrumb").textContent).not.toBe(""));
    rename("Renamed");
    expect(update).toHaveBeenCalledWith("note-001", { path: "captures/Renamed" });
  });

  it("overlays no link a rename rewrites until the agent access rules have loaded", async () => {
    await unlockForTest();
    await transport.folders.settings.set("captures", "shared");
    const ref = store.notes.get("note-001");
    if (!ref) throw new Error("seed changed");
    ref.frontmatter = { project: "[[decisions/mock-layer]]" };
    // The rules never arrive, so which notes agents can read is not known.
    const rules = vi
      .spyOn(transport.folders.settings, "list")
      .mockReturnValue(new Promise(() => {}));
    onTestFinished(() => rules.mockRestore());
    let release: () => void = () => {};
    const held = new Promise<void>((r) => {
      release = r;
    });
    const real = transport.notes.updateMetadata.bind(transport.notes);
    const update = vi
      .spyOn(transport.notes, "updateMetadata")
      .mockImplementation(async (id, patch) => {
        await held;
        return real(id, patch);
      });
    onTestFinished(() => update.mockRestore());
    renderView(() => <NoteReadView noteId="note-002" />);
    await waitFor(() => expect(screen.getByTestId("note-breadcrumb").textContent).not.toBe(""), {
      timeout: 3000,
    });
    const { createNotesStore } = await import("@/lib/notes/store");
    const { createRoot } = await import("solid-js");
    const view = createRoot(() => createNotesStore());

    // From captures, "2026-05-16" names note-001 itself, so only the path
    // would reach the renamed note, which agents cannot read.
    const title = document.querySelector("input") as HTMLInputElement;
    fireEvent.focus(title);
    fireEvent.input(title, { target: { value: "2026-05-16" } });
    fireEvent.blur(title);

    const note = (id: string) => view.allNotes().find((n) => n.note_id === id);
    await waitFor(() => expect(note("note-002")?.path).toBe("decisions/2026-05-16"));
    expect(note("note-001")?.frontmatter).toEqual({ project: "[[decisions/mock-layer]]" });
    release();
  });

  it("does not rewrite a note's structure from nothing while the list has failed", async () => {
    await unlockForTest();
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    onTestFinished(() => quiet.mockRestore());
    const list = vi
      .spyOn(transport.notes, "list")
      .mockRejectedValue(new ApiErrorResponse(502, { code: "server_error", message: "deploying" }));
    onTestFinished(() => list.mockRestore());
    const update = vi.spyOn(transport.notes, "updateMetadata");
    onTestFinished(() => update.mockRestore());
    const saved = vi.spyOn(transport.notes, "patchBody");
    onTestFinished(() => saved.mockRestore());
    renderView(() => <NoteReadView noteId="note-001" />);
    await waitFor(() => expect(screen.getByText(/First capture body/)).toBeInTheDocument(), {
      timeout: 3000,
    });

    const editable = screen
      .getByTestId("note-editor-surface")
      .querySelector<HTMLElement>("[contenteditable]") as HTMLElement;
    editable.textContent = `${editable.textContent} edited`;
    fireEvent.input(editable, { bubbles: true });
    await waitFor(() => expect(saved).toHaveBeenCalled(), { timeout: 3000 });
    await saved.mock.results[0]?.value;
    await new Promise((resolve) => setTimeout(resolve, 20));

    // The body still saves. Its section ids wait for the structure they build on.
    expect(update).not.toHaveBeenCalled();
  });

  /** Type at the end of the open note and wait for its body save to land. */
  async function editAndSave(saved: { mock: { results: Array<{ value: unknown }> } }) {
    const editable = screen
      .getByTestId("note-editor-surface")
      .querySelector<HTMLElement>("[contenteditable]") as HTMLElement;
    const before = saved.mock.results.length;
    editable.textContent = `${editable.textContent} edited`;
    fireEvent.input(editable, { bubbles: true });
    await waitFor(() => expect(saved.mock.results.length).toBeGreaterThan(before), {
      timeout: 3000,
    });
    await saved.mock.results.at(-1)?.value;
  }

  it("does not send a structure too large to store, and says so calmly", async () => {
    // One long paragraph: its structure is about its own size again, past
    // what a note's metadata may hold, while the body is well within its own.
    const note = store.notes.get("note-001");
    if (note) note.body = "word ".repeat(120_000);
    await unlockForTest();
    const update = vi.spyOn(transport.notes, "updateMetadata");
    onTestFinished(() => update.mockRestore());
    const saved = vi.spyOn(transport.notes, "patchBody");
    onTestFinished(() => saved.mockRestore());
    renderView(() => <NoteReadView noteId="note-001" />);
    await waitFor(() => expect(screen.getByTestId("note-editor-surface")).toBeInTheDocument(), {
      timeout: 3000,
    });
    await waitFor(() => expect(screen.getByTestId("note-breadcrumb").textContent).not.toBe(""));

    await editAndSave(saved);

    // The decision not to send is taken when the notice appears.
    const notice = await waitFor(() => screen.getByTestId("note-structure-unsaved"));
    // Never sent: the server would refuse it, and nothing would say so.
    expect(update).not.toHaveBeenCalled();
    expect(notice).toHaveTextContent(/too large/);
    expect(notice).toHaveTextContent(/text is saved/);

    // Said once, not once a save.
    await editAndSave(saved);
    expect(screen.getAllByTestId("note-structure-unsaved")).toHaveLength(1);
  });

  it("says it where it cannot push the text being typed, in a live region already there", async () => {
    await unlockForTest();
    const update = vi
      .spyOn(transport.notes, "updateMetadata")
      .mockRejectedValue(new ApiErrorResponse(502, { code: "server_error", message: "deploying" }));
    onTestFinished(() => update.mockRestore());
    const saved = vi.spyOn(transport.notes, "patchBody");
    onTestFinished(() => saved.mockRestore());
    renderView(() => <NoteReadView noteId="note-001" />);
    await waitFor(() => expect(screen.getByText(/First capture body/)).toBeInTheDocument(), {
      timeout: 3000,
    });
    await waitFor(() => expect(screen.getByTestId("note-breadcrumb").textContent).not.toBe(""));

    // Mounted empty before there is anything to say, so a screen reader
    // announces the line when it arrives.
    const region = screen.getByTestId("note-structure-status");
    expect(region).toHaveAttribute("role", "status");
    expect(region).toBeEmptyDOMElement();

    await editAndSave(saved);
    const notice = await waitFor(() => screen.getByTestId("note-structure-unsaved"));
    expect(region).toContainElement(notice);
    // Below the text, so its arrival does not move what is being typed.
    const surface = screen.getByTestId("note-editor-surface");
    expect(surface.compareDocumentPosition(region) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("says when a note's structure failed to save, until one saves", async () => {
    await unlockForTest();
    const update = vi
      .spyOn(transport.notes, "updateMetadata")
      .mockRejectedValue(new ApiErrorResponse(502, { code: "server_error", message: "deploying" }));
    onTestFinished(() => update.mockRestore());
    const saved = vi.spyOn(transport.notes, "patchBody");
    onTestFinished(() => saved.mockRestore());
    renderView(() => <NoteReadView noteId="note-001" />);
    await waitFor(() => expect(screen.getByText(/First capture body/)).toBeInTheDocument(), {
      timeout: 3000,
    });
    await waitFor(() => expect(screen.getByTestId("note-breadcrumb").textContent).not.toBe(""));

    await editAndSave(saved);
    await waitFor(() => expect(update).toHaveBeenCalled());
    await waitFor(() =>
      expect(screen.getByTestId("note-structure-unsaved")).toHaveTextContent(/next change/),
    );

    update.mockRestore();
    await editAndSave(saved);
    await waitFor(() => expect(screen.queryByTestId("note-structure-unsaved")).toBeNull());
  });

  it("offers no frontmatter to edit until the list that holds it has loaded", async () => {
    await unlockForTest();
    const list = vi
      .spyOn(transport.notes, "list")
      .mockRejectedValue(new ApiErrorResponse(502, { code: "server_error", message: "deploying" }));
    onTestFinished(() => list.mockRestore());
    renderWithUi(createWorkspaceUi(), () => (
      <MemoryRouter>
        <Route path="*" component={() => <NoteReadView noteId="note-001" />} />
      </MemoryRouter>
    ));
    await waitFor(() => expect(screen.getByText(/First capture body/)).toBeInTheDocument(), {
      timeout: 3000,
    });
    // Its text would stand for an empty mapping, and saving it would wipe the real one.
    expect(document.querySelector("textarea")).toBeNull();

    list.mockRestore();
    refetchNotes();
    await waitFor(() => expect(document.querySelector("textarea")).not.toBeNull());
  });

  it("lays its frontmatter pane out in the column itself, so the pane fills it", async () => {
    await unlockForTest();
    const { drawerMount } = renderWithUi(createWorkspaceUi(), () => (
      <MemoryRouter>
        <Route path="*" component={() => <NoteReadView noteId="note-001" />} />
      </MemoryRouter>
    ));
    const pane = await screen.findByTestId("right-pane", {}, { timeout: 3000 });
    expect(drawerMount.contains(pane)).toBe(true);
    expect(layoutParent(pane)).toBe(drawerMount);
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
