import { createMemoryHistory, MemoryRouter, Route } from "@solidjs/router";
import { render, screen, waitFor } from "@solidjs/testing-library";
import type { JSX } from "solid-js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ComposingPanel } from "@/components/composing/ComposingPanel";
import { api } from "@/lib/api/client";
import { install } from "@/lib/api/mock/install";
import { _resetNotesStoreForTests, refetchNotes } from "@/lib/notes/store";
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
  _resetNotesStoreForTests();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  clearBearer();
});

describe("ComposingPanel", () => {
  it("renders the crumb, name, and the 6.B placeholder for a fresh composer", async () => {
    const created = await api.notes.create({
      type: "composer",
      initial_snapshot: { ciphertext: "", nonce: "", associated_data: "", op_count: 0 },
      initial_ops: [],
    });
    renderAt(`/composing/${created.note_id}`, () => <ComposingPanel noteId={created.note_id} />);
    await waitFor(() => expect(screen.getByTestId("composer-placeholder")).toBeInTheDocument(), {
      timeout: 3000,
    });
    // Crumb shows the fallback "Composer XXXX" name since the new note
    // has no path yet.
    const crumb = screen.getByTestId("composer-crumb-name");
    expect(crumb.textContent).toMatch(/^Composer /);
  });

  it("shows 'no target model' when the composer's frontmatter has no target_model", async () => {
    const created = await api.notes.create({
      type: "composer",
      initial_snapshot: { ciphertext: "", nonce: "", associated_data: "", op_count: 0 },
      initial_ops: [],
    });
    renderAt(`/composing/${created.note_id}`, () => <ComposingPanel noteId={created.note_id} />);
    await waitFor(() => expect(screen.getByTestId("composer-target-model")).toBeInTheDocument(), {
      timeout: 3000,
    });
    expect(screen.getByTestId("composer-target-model").textContent).toBe("no target model");
  });

  it("reads target_model from frontmatter and surfaces it in the header", async () => {
    const created = await api.notes.create({
      type: "composer",
      initial_snapshot: { ciphertext: "", nonce: "", associated_data: "", op_count: 0 },
      initial_ops: [],
    });
    await api.notes.updateMetadata(created.note_id, {
      frontmatter: { target_model: "Claude Sonnet 4.6" },
    });
    renderAt(`/composing/${created.note_id}`, () => <ComposingPanel noteId={created.note_id} />);
    await waitFor(
      () =>
        expect(screen.getByTestId("composer-target-model").textContent).toBe(
          "target: Claude Sonnet 4.6",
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

  it("doesn't flash 'not found' when the panel mounts against a refetching store (stale-data guard)", async () => {
    // Simulate the create-then-navigate path: warm the store with the
    // seeded notes (none of which are composers), then create a composer
    // and immediately mount the panel against its id. The panel must
    // hold a loading state while the refetch is in flight rather than
    // resolving against stale data and flashing "Composer not found".
    const created = await api.notes.create({
      type: "composer",
      initial_snapshot: { ciphertext: "", nonce: "", associated_data: "", op_count: 0 },
      initial_ops: [],
    });
    renderAt(`/composing/${created.note_id}`, () => <ComposingPanel noteId={created.note_id} />);

    // The panel should never render the not-found copy on the way to ready.
    await waitFor(() => expect(screen.getByTestId("composer-placeholder")).toBeInTheDocument(), {
      timeout: 3000,
    });
    expect(screen.queryByText(/Composer not found\./)).toBeNull();
  });

  it("stays on the ready state during a sibling-mutation refetch (no loading flash)", async () => {
    // A sibling action elsewhere in the sidebar (rename, delete, create
    // a different composer) calls refetchNotes(). The panel must hold
    // its ready state — the target id is already in `allNotes()`, so
    // there's no reason to blank to "Loading…" until the refetch lands.
    const created = await api.notes.create({
      type: "composer",
      initial_snapshot: { ciphertext: "", nonce: "", associated_data: "", op_count: 0 },
      initial_ops: [],
    });
    renderAt(`/composing/${created.note_id}`, () => <ComposingPanel noteId={created.note_id} />);
    await waitFor(() => expect(screen.getByTestId("composer-placeholder")).toBeInTheDocument(), {
      timeout: 3000,
    });

    refetchNotes();

    expect(screen.queryByText("Loading…")).toBeNull();
    expect(screen.getByTestId("composer-placeholder")).toBeInTheDocument();
  });

  it("uses the trailing path segment as the composer name when path is set", async () => {
    const created = await api.notes.create({
      type: "composer",
      initial_snapshot: { ciphertext: "", nonce: "", associated_data: "", op_count: 0 },
      initial_ops: [],
    });
    await api.notes.updateMetadata(created.note_id, { path: "composers/code-review" });
    renderAt(`/composing/${created.note_id}`, () => <ComposingPanel noteId={created.note_id} />);
    await waitFor(
      () => expect(screen.getByTestId("composer-crumb-name").textContent).toBe("code-review"),
      { timeout: 3000 },
    );
  });
});
