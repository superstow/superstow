import { createMemoryHistory, MemoryRouter, Route } from "@solidjs/router";
import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import type { JSX } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type WorkspaceUi, WorkspaceUiProvider } from "@/components/chrome/workspace-ui";
import { ComposingPanel } from "@/components/composing/ComposingPanel";
import { _resetNotesStoreForTests, refetchNotes } from "@/lib/notes/store";
import { sessionStore } from "@/lib/session";
import { transport } from "@/lib/transport";
import { install, store } from "../../../support/fake-engine";
import { lockForTest, unlockForTest } from "../../../support/unlock";

/** A workspace-ui stub with the right pane open + a real mount node, so the
 *  Composer pane (portaled into the shell's right drawer) renders. */
function workspaceUi(): WorkspaceUi {
  const mount = document.createElement("div");
  document.body.appendChild(mount);
  return {
    collapsed: () => false,
    toggleSidebar: () => {},
    infoOpen: () => true,
    toggleInfo: () => {},
    setInfoOpen: () => {},
    rightDrawerMount: () => mount,
    hasFrontmatter: () => false,
    setHasFrontmatter: () => {},
  };
}

function renderAt(path: string, component: () => JSX.Element) {
  const history = createMemoryHistory();
  history.set({ value: path });
  return render(() => (
    <MemoryRouter history={history}>
      <Route
        path="*"
        component={() => (
          <WorkspaceUiProvider value={workspaceUi()}>{component()}</WorkspaceUiProvider>
        )}
      />
    </MemoryRouter>
  ));
}

async function freshComposer(): Promise<string> {
  const created = await transport.notes.createNote({ type: "composer", body: null });
  return created.note_id;
}

beforeEach(async () => {
  sessionStore.signOut();
  install();
  _resetNotesStoreForTests();
  await unlockForTest();
});

afterEach(() => {
  sessionStore.signOut();
  lockForTest();
});

describe("ComposingPanel", () => {
  it("renders the structured surface for a fresh composer", async () => {
    const id = await freshComposer();
    renderAt(`/composing/${id}`, () => <ComposingPanel noteId={id} />);
    await waitFor(
      () => expect(screen.getByTestId("composer-instructions-surface")).toBeInTheDocument(),
      { timeout: 3000 },
    );
    expect(screen.getByTestId("composer-refs")).toBeInTheDocument();
    expect(screen.getByTestId("composer-toolbar")).toBeInTheDocument();
  });

  it("applies a per-composer context_window to the token budget readout", async () => {
    const id = await freshComposer();
    await transport.notes.updateMetadata(id, { frontmatter: { context_window: 128000 } });
    renderAt(`/composing/${id}`, () => <ComposingPanel noteId={id} />);
    await waitFor(() => expect(screen.getByText(/of 128K/)).toBeInTheDocument(), { timeout: 3000 });
  });

  it("reflects the frontmatter wrapper format in the toolbar and persists a toggle", async () => {
    const id = await freshComposer();
    await transport.notes.updateMetadata(id, { frontmatter: { wrapper_format: "markdown" } });
    const patchSpy = vi.spyOn(transport.notes, "updateMetadata");
    renderAt(`/composing/${id}`, () => <ComposingPanel noteId={id} />);

    await waitFor(
      () =>
        expect(screen.getByTestId("composer-format-markdown").getAttribute("data-active")).toBe(""),
      { timeout: 3000 },
    );
    fireEvent.click(screen.getByTestId("composer-format-json"));
    await waitFor(() =>
      expect(patchSpy).toHaveBeenCalledWith(id, { frontmatter: { wrapper_format: "json" } }),
    );
  });

  it("swapping wrapper format persists but never refetches the list or re-decrypts the body", async () => {
    const id = await freshComposer();
    renderAt(`/composing/${id}`, () => <ComposingPanel noteId={id} />);
    await waitFor(
      () => expect(screen.getByTestId("composer-instructions-surface")).toBeInTheDocument(),
      { timeout: 3000 },
    );

    // Spy AFTER the initial load so we only capture post-swap traffic.
    const listSpy = vi.spyOn(transport.notes, "list");
    const readSpy = vi.spyOn(transport.notes, "readComposerBody");
    const patchSpy = vi.spyOn(transport.notes, "updateMetadata");

    fireEvent.click(screen.getByTestId("composer-format-json"));

    // The format change persists in the background...
    await waitFor(() =>
      expect(patchSpy).toHaveBeenCalledWith(id, { frontmatter: { wrapper_format: "json" } }),
    );
    // ...and the toolbar reflects it immediately (optimistic).
    await waitFor(() =>
      expect(screen.getByTestId("composer-format-json").getAttribute("data-active")).toBe(""),
    );
    // Let any stray effects settle, then assert no list refetch / body reload.
    await new Promise((r) => setTimeout(r, 50));
    expect(listSpy).not.toHaveBeenCalled();
    expect(readSpy).not.toHaveBeenCalled();
  });

  it("shows an empty target_model field when frontmatter has none", async () => {
    const id = await freshComposer();
    renderAt(`/composing/${id}`, () => <ComposingPanel noteId={id} />);
    const input = (await waitFor(() => screen.getByTestId("composer-field-target-model"), {
      timeout: 3000,
    })) as HTMLInputElement;
    expect(input.value).toBe("");
  });

  it("reads target_model from frontmatter into the right pane", async () => {
    const id = await freshComposer();
    await transport.notes.updateMetadata(id, {
      frontmatter: { target_model: "Claude Sonnet 4.6" },
    });
    renderAt(`/composing/${id}`, () => <ComposingPanel noteId={id} />);
    await waitFor(
      () =>
        expect((screen.getByTestId("composer-field-target-model") as HTMLInputElement).value).toBe(
          "Claude Sonnet 4.6",
        ),
      { timeout: 3000 },
    );
  });

  it("renders 'not found' for an unknown composer id", async () => {
    renderAt("/composing/note-does-not-exist", () => (
      <ComposingPanel noteId="note-does-not-exist" />
    ));
    await waitFor(() => expect(screen.getByText(/Composer not found\./)).toBeInTheDocument(), {
      timeout: 3000,
    });
  });

  it("renders 'isn't a composer' when the id points at a non-composer note", async () => {
    renderAt("/composing/note-001", () => <ComposingPanel noteId="note-001" />);
    await waitFor(() => expect(screen.getByText(/isn't a composer/)).toBeInTheDocument(), {
      timeout: 3000,
    });
  });

  it("doesn't flash 'not found' while a refetch is in flight (stale-data guard)", async () => {
    const id = await freshComposer();
    renderAt(`/composing/${id}`, () => <ComposingPanel noteId={id} />);
    await waitFor(
      () => expect(screen.getByTestId("composer-instructions-surface")).toBeInTheDocument(),
      { timeout: 3000 },
    );
    expect(screen.queryByText(/Composer not found\./)).toBeNull();
  });

  it("stays on the ready state during a sibling-mutation refetch (no loading flash)", async () => {
    const id = await freshComposer();
    renderAt(`/composing/${id}`, () => <ComposingPanel noteId={id} />);
    await waitFor(
      () => expect(screen.getByTestId("composer-instructions-surface")).toBeInTheDocument(),
      { timeout: 3000 },
    );

    refetchNotes();

    expect(screen.queryByText("Loading…")).toBeNull();
    expect(screen.getByTestId("composer-instructions-surface")).toBeInTheDocument();
  });

  it("shows the unreadable state when the stored body is not a composer body", async () => {
    // desktop wire: note bodies are plaintext, so the old wrong-key path no
    // longer exists in the webview. The unreadable state is still reachable
    // through the other half of the component's guard: a stored body that
    // isn't a serialised composer document (an older build, a foreign tool,
    // a hand-edited file).
    const id = await freshComposer();
    const note = store.notes.get(id);
    if (!note) throw new Error("composer was not created");
    note.body = "# just markdown, not a composer document";

    renderAt(`/composing/${id}`, () => <ComposingPanel noteId={id} />);
    await waitFor(
      () => expect(screen.getByText(/Couldn't read this composer/)).toBeInTheDocument(),
      { timeout: 3000 },
    );
  });

  it("renders the trashed card (not the surface) for a soft-deleted composer", async () => {
    const id = await freshComposer();
    await transport.notes.delete(id);
    renderAt(`/composing/${id}`, () => <ComposingPanel noteId={id} />);
    await waitFor(() => expect(screen.getByTestId("trashed-composer-card")).toBeInTheDocument(), {
      timeout: 3000,
    });
    expect(screen.queryByTestId("composer-instructions-surface")).toBeNull();
  });

  it("uses the trailing path segment as the composer title when path is set", async () => {
    const id = await freshComposer();
    await transport.notes.updateMetadata(id, { path: "composers/code-review" });
    renderAt(`/composing/${id}`, () => <ComposingPanel noteId={id} />);
    await waitFor(
      () =>
        expect((screen.getByTestId("note-title") as HTMLInputElement).value).toBe("code-review"),
      { timeout: 3000 },
    );
  });
});
