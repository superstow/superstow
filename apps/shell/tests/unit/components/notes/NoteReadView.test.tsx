/**
 * Integration test: render NoteReadView against the seeded fake transport and
 * exercise the error paths the surface handles.
 */

import { MemoryRouter, Route } from "@solidjs/router";
import { fireEvent, screen, waitFor } from "@solidjs/testing-library";
import { Suspense } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { RouteErrorBoundary } from "@/components/chrome/RouteErrorBoundary";
import { NoteReadView } from "@/components/notes/NoteReadView";
import { ApiErrorResponse } from "@/lib/api/errors";
import { EnvelopeError } from "@/lib/crypto";
import { _resetNotesStoreForTests, refetchNotes } from "@/lib/notes/store";
import { sessionStore } from "@/lib/session";
import { transport } from "@/lib/transport";
import { seed, store } from "../../../support/fake-transport";
import { renderRouted } from "../../../support/router";
import { staysOnPage } from "../../../support/stays-on-page";
import { lockForTest, unlockForTest } from "../../../support/unlock";
import { createWorkspaceUi, layoutParent, renderWithUi } from "../../../support/workspace-ui";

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

/** Another tab or device saves `body` over the note's head. */
async function writeElsewhere(noteId: string, body: string) {
  const head = await transport.notes.readBody(noteId, { fresh: true });
  await transport.notes.patchBody(noteId, {
    body,
    previousSnapshotId: head.snapshotId,
    opCount: head.opCount + 1,
  });
}

function typeInto(surface: HTMLElement, text: string) {
  const editable = surface.querySelector<HTMLElement>("[contenteditable]");
  if (!editable) throw new Error("editor contenteditable not found");
  editable.textContent = (editable.textContent ?? "") + text;
  fireEvent.input(editable, { bubbles: true });
}

// NoteReadView embeds NoteRightPane, which uses useNavigate, so every render
// goes through a router.
describe("NoteReadView", () => {
  it("renders the seeded note body", async () => {
    await unlockForTest();
    renderRouted(() => <NoteReadView noteId="note-001" />);
    await waitFor(() => expect(screen.getByText(/First capture body/)).toBeInTheDocument());
  });

  it("shows an embedded note's text inline, and saves the embed as written", async () => {
    await unlockForTest();
    await transport.notes.createNote({ body: "# Goals\n\nShip the embed.", path: "Plan" });
    const host = await transport.notes.createNote({ body: "Before\n\n![[Plan]]", path: "Host" });
    renderRouted(() => <NoteReadView noteId={host.note_id} />);
    await waitFor(() => expect(screen.getByText("Ship the embed.")).toBeInTheDocument());
    const frame = screen.getByText("Ship the embed.").closest(".mv-embed-node");
    expect(frame?.getAttribute("contenteditable")).toBe("false");
    expect(frame?.querySelector("[data-embed-open]")?.textContent).toBe("Plan");
    expect((await transport.notes.readBody(host.note_id)).body).toBe("Before\n\n![[Plan]]");
  });

  it("opens the note's history beside it from the address, and closes it again", async () => {
    await unlockForTest();
    const { history } = renderRouted(
      () => <NoteReadView noteId="note-001" />,
      "/notes/note-001?history=1",
    );
    expect(await screen.findByRole("complementary", { name: "History" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Close history" }));
    await waitFor(() => expect(history.get()).toBe("/notes/note-001"));
    expect(screen.queryByRole("complementary", { name: "History" })).toBeNull();
  });

  it("shows the not-found state for an unknown note id", async () => {
    await unlockForTest();
    renderRouted(() => <NoteReadView noteId="note-does-not-exist" />);
    await waitFor(() => expect(screen.getByText("Note not found.")).toBeInTheDocument());
  });

  it("opens a trashed note as a notice, never as an editor whose saves fail", async () => {
    // The server still serves a trashed note's body (for restore) but refuses
    // every write to it, so an editor here would fail each save with a 404.
    await unlockForTest();
    await transport.notes.delete("note-002");
    renderRouted(() => <NoteReadView noteId="note-002" />);
    await waitFor(() => expect(screen.getByText("This note is in the trash.")).toBeInTheDocument());
    expect(screen.queryByTestId("note-editor-surface")).toBeNull();
  });

  it("keeps the editor, and its unsaved text, when the open note is trashed elsewhere", async () => {
    await unlockForTest();
    renderRouted(() => <NoteReadView noteId="note-002" />);
    await waitFor(() => expect(screen.getByTestId("note-editor-surface")).toBeInTheDocument());
    await transport.notes.delete("note-002");
    refetchNotes();
    await new Promise((r) => setTimeout(r, 300));
    expect(screen.getByTestId("note-editor-surface")).toBeInTheDocument();
    expect(screen.queryByText("This note is in the trash.")).toBeNull();
  });

  it("shows a version written elsewhere, or asks when typing here is unsaved", async () => {
    await unlockForTest();
    renderRouted(() => (
      <Suspense>
        <NoteReadView noteId="note-002" />
      </Suspense>
    ));
    const surface = await screen.findByTestId("note-editor-surface");
    await writeElsewhere("note-002", "Written elsewhere.");
    refetchNotes();
    await waitFor(() => expect(surface.textContent).toContain("Written elsewhere."));

    // Typing here not saved yet: the page keeps it, and the card shows both.
    typeInto(surface, " Typed here.");
    await writeElsewhere("note-002", "Written again.");
    refetchNotes();
    expect(await screen.findByText(/changed somewhere else/i)).toBeInTheDocument();
    expect(surface.textContent).toContain("Typed here.");
    const stays = staysOnPage(surface);
    fireEvent.click(screen.getByRole("button", { name: "Compare" }));
    const compare = await screen.findByRole("region", { name: "Your version and theirs" });
    await waitFor(() => expect(compare.querySelector("ins")?.textContent).toContain("again"));
    expect(compare.querySelector("del")?.textContent).toContain("Typed here");
    expect(stays()).toBe(true);
  });

  // A read of the head that was out while this page saved: what it read is
  // shown only if it is newer than the save.
  it.each([
    {
      name: "never puts back an older version read before this page saved",
      writtenAfter: null,
      shows: "Typed here.",
    },
    {
      name: "shows a version written elsewhere after this page saved",
      writtenAfter: "Written after the save.",
      shows: "Written after the save.",
    },
  ])("$name", async ({ writtenAfter, shows }) => {
    await unlockForTest();
    let release: () => void = () => {};
    const held = new Promise<void>((r) => {
      release = r;
    });
    const real = transport.notes.readBody.bind(transport.notes);
    renderRouted(() => <NoteReadView noteId="note-002" />);
    const surface = await screen.findByTestId("note-editor-surface");
    const saved = vi.spyOn(transport.notes, "patchBody");
    onTestFinished(() => saved.mockRestore());
    // A slow read: it lands after the save below, with the head as it was
    // when asked for, or as another writer left it after the save.
    const read = vi.spyOn(transport.notes, "readBody").mockImplementation(async (id, opts) => {
      if (opts?.fresh) return real(id, opts);
      const asked = writtenAfter ? null : real(id, opts);
      await held;
      return asked ?? real(id, opts);
    });
    onTestFinished(() => read.mockRestore());
    // The row moves without its text (a rename elsewhere), so the page reads the head.
    const row = store.notes.get("note-002");
    if (!row) throw new Error("seed changed");
    row.updated_at = new Date(Date.now() + 1000).toISOString();
    refetchNotes();
    await waitFor(() => expect(read).toHaveBeenCalled());

    typeInto(surface, " Typed here.");
    await waitFor(() => expect(saved).toHaveBeenCalled());
    await saved.mock.results[0]?.value;
    if (writtenAfter) await writeElsewhere("note-002", writtenAfter);
    release();
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(surface.textContent).toContain(shows);
  });

  it("shows the note's text as markdown, read-only, from a toggle", async () => {
    await unlockForTest();
    const made = await transport.notes.createNote({
      body: "# Plan\n\nShip **today**.",
      path: "Plan",
    });
    renderRouted(() => <NoteReadView noteId={made.note_id} />);
    const toggle = await screen.findByRole("button", { name: "Markdown" });
    expect(toggle).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(toggle);
    const source = screen.getByRole("region", { name: "Markdown" });
    expect(source.textContent).toBe("# Plan\n\nShip **today**.");
    expect(source.querySelector("[contenteditable]")).toBeNull();
    // Nothing edits the text out of sight while it shows.
    expect(screen.getByRole("button", { name: "Bold" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Undo" })).toBeDisabled();
    // A newer version from elsewhere shows here too.
    await writeElsewhere(made.note_id, "# Plan\n\nShip *tomorrow*.");
    refetchNotes();
    await waitFor(() =>
      expect(screen.getByRole("region", { name: "Markdown" }).textContent).toBe(
        "# Plan\n\nShip *tomorrow*.",
      ),
    );
    fireEvent.click(toggle);
    expect(screen.getByRole("button", { name: "Bold" })).toBeEnabled();
    expect(screen.queryByRole("region", { name: "Markdown" })).toBeNull();
    expect(screen.getByText("tomorrow")).toBeInTheDocument();
  });

  it("calls onUnauthorized when the vault is locked", async () => {
    // Lock AFTER the render's setup: a locked vault has no content key in
    // memory, so reads are refused. The body read is under test; the notes
    // list behind the view would be refused too, with nothing to catch it.
    lockForTest();
    const list = vi.spyOn(transport.notes, "list").mockResolvedValue([]);
    onTestFinished(() => list.mockRestore());
    const onUnauthorized = vi.fn();
    renderRouted(() => <NoteReadView noteId="note-001" onUnauthorized={onUnauthorized} />);
    await waitFor(() => expect(onUnauthorized).toHaveBeenCalled(), { timeout: 1000 });
  });

  it("shows the unreadable-note state, with its code, for a body that will not decrypt", async () => {
    await unlockForTest();
    // The class the crypto layer really throws.
    const read = vi
      .spyOn(transport.notes, "readBody")
      .mockRejectedValue(new EnvelopeError("decrypt_failed", "decrypt_failed"));
    onTestFinished(() => read.mockRestore());
    renderRouted(() => <NoteReadView noteId="note-001" />);
    await waitFor(() =>
      expect(screen.getByText("Could not decrypt this note.")).toBeInTheDocument(),
    );
    expect(screen.getByText("code: crypto.decrypt_failed")).toBeInTheDocument();
    expect(screen.queryByText(/Couldn't load this note/)).toBeNull();
  });

  it("keeps the open note when a background refetch of the notes list fails", async () => {
    await unlockForTest();
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    onTestFinished(() => quiet.mockRestore());
    renderRouted(() => (
      <RouteErrorBoundary>
        <NoteReadView noteId="note-001" />
      </RouteErrorBoundary>
    ));
    // The note's text, and its proposal's "Yours" side, both show it.
    await waitFor(() =>
      expect(screen.getAllByText(/First capture body/).length).toBeGreaterThan(0),
    );

    const list = vi
      .spyOn(transport.notes, "list")
      .mockRejectedValue(new ApiErrorResponse(502, { code: "server_error", message: "deploying" }));
    onTestFinished(() => list.mockRestore());
    refetchNotes();
    await waitFor(() => expect(list).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(screen.queryByText("This page stopped working.")).toBeNull();
    expect(screen.getAllByText(/First capture body/).length).toBeGreaterThan(0);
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
    renderRouted(() => (
      <RouteErrorBoundary>
        <NoteReadView noteId="note-001" />
      </RouteErrorBoundary>
    ));
    await waitFor(() => expect(screen.getByText(/First capture body/)).toBeInTheDocument());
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
    renderRouted(() => <NoteReadView noteId="note-002" />);
    await waitFor(() => expect(screen.getByTestId("note-breadcrumb").textContent).not.toBe(""));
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
    // Shown as done but not sent: the page says it is still saving, and asks if left.
    const leave = new Event("beforeunload", { cancelable: true });
    expect(window.dispatchEvent(leave)).toBe(false);
    expect(await screen.findByText(/^Saving/)).toBeInTheDocument();
    release();
    await waitFor(() => expect(screen.queryByText(/^Saving/)).toBeNull());
  });

  it("saves an edit as its text alone, with no metadata write beside it", async () => {
    await unlockForTest();
    const update = vi.spyOn(transport.notes, "updateMetadata");
    onTestFinished(() => update.mockRestore());
    const saved = vi.spyOn(transport.notes, "patchBody");
    onTestFinished(() => saved.mockRestore());
    renderRouted(() => <NoteReadView noteId="note-001" />);
    await waitFor(() => expect(screen.getByText(/First capture body/)).toBeInTheDocument());
    await waitFor(() => expect(screen.getByTestId("note-breadcrumb").textContent).not.toBe(""));

    const editable = screen
      .getByTestId("note-editor-surface")
      .querySelector<HTMLElement>("[contenteditable]") as HTMLElement;
    editable.textContent = `${editable.textContent} edited`;
    fireEvent.input(editable, { bubbles: true });
    await waitFor(() => expect(saved).toHaveBeenCalled());
    await saved.mock.results[0]?.value;
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect((await transport.notes.readBody("note-001")).body).toMatch(/edited$/);
    expect(update).not.toHaveBeenCalled();
  });

  it("moves the Saved time for a properties save, as for a text save", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const time = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });
    const savedAt = (h: number, m: number) => `Saved ${time.format(new Date(2026, 11, 22, h, m))}`;
    vi.setSystemTime(new Date(2026, 11, 22, 10, 0));
    await unlockForTest();
    renderWithUi(createWorkspaceUi(), () => (
      <MemoryRouter>
        <Route path="*" component={() => <NoteReadView noteId="note-001" />} />
      </MemoryRouter>
    ));
    await waitFor(() => expect(screen.getByText(/First capture body/)).toBeInTheDocument());
    typeInto(screen.getByTestId("note-editor-surface"), " edited");
    expect(await screen.findByText(savedAt(10, 0), {}, { timeout: 3000 })).toBeInTheDocument();

    vi.setSystemTime(new Date(2026, 11, 22, 11, 30));
    const [box] = await screen.findAllByRole("textbox", { name: "Value of source" });
    if (!box) throw new Error("no property to change");
    fireEvent.focusIn(box);
    fireEvent.input(box, { target: { value: "elsewhere" } });
    fireEvent.change(box);
    fireEvent.focusOut(box);
    expect(await screen.findByText(savedAt(11, 30))).toBeInTheDocument();
  });

  it("shows a note whose saved time cannot be read, with no time", async () => {
    await unlockForTest();
    const note = store.notes.get("note-001");
    if (!note) throw new Error("seed changed");
    store.notes.set("note-001", { ...note, updated_at: "no date" });
    renderWithUi(createWorkspaceUi(), () => (
      <MemoryRouter>
        <Route path="*" component={() => <NoteReadView noteId="note-001" />} />
      </MemoryRouter>
    ));
    await waitFor(() => expect(screen.getByText(/First capture body/)).toBeInTheDocument());
    await waitFor(() => expect(document.querySelector("[data-state=idle]")).toBeInTheDocument());
    expect(screen.queryByText(/^Saved/)).not.toBeInTheDocument();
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
    await waitFor(() => expect(screen.getByText(/First capture body/)).toBeInTheDocument());
    // Its fields would stand for an empty mapping, and saving them would wipe the real one.
    expect(screen.queryByTestId("properties-list")).toBeNull();

    list.mockRestore();
    refetchNotes();
    await waitFor(() => expect(screen.getByTestId("properties-list")).toBeInTheDocument());
  });

  it("lays its frontmatter pane out in the column itself, so the pane fills it", async () => {
    await unlockForTest();
    const { drawerMount } = renderWithUi(createWorkspaceUi(), () => (
      <MemoryRouter>
        <Route path="*" component={() => <NoteReadView noteId="note-001" />} />
      </MemoryRouter>
    ));
    const pane = await screen.findByTestId("right-pane");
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
    renderRouted(() => <NoteReadView noteId="note-001" />);
    await waitFor(() => expect(screen.getByText(/Couldn't load this note/)).toBeInTheDocument());
    expect(screen.getByRole("button", { name: /Try again/ })).toBeInTheDocument();
  });
});
