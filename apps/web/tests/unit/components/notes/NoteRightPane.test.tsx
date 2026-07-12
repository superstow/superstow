/**
 * Integration test: the frontmatter form (NoteRightPane) resolves its schema
 * from the runtime type registry, so a user-defined `note-type` note renders
 * its custom fields as readily as the built-ins.
 */

import { MemoryRouter, Route } from "@solidjs/router";
import { render, screen, waitFor } from "@solidjs/testing-library";
import type { JSX } from "solid-js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NoteRightPane } from "@/components/notes/NoteRightPane";
import { api } from "@/lib/api/client";
import { install } from "@/lib/api/mock/install";
import { SEED_ACCOUNT_NUMBER, SEED_BEARER_TOKEN } from "@/lib/api/mock/seed";
import { serializeTypeDefinition } from "@/lib/notes/registry";
import { _resetNotesStoreForTests, enableNotesOnClient, refetchNotes } from "@/lib/notes/store";
import { sessionStore } from "@/lib/session";

// NoteRightPane uses useNavigate (the "Referenced by" rows), so renders need a
// Router context.
function renderPane(component: () => JSX.Element) {
  return render(() => (
    <MemoryRouter>
      <Route path="*" component={component} />
    </MemoryRouter>
  ));
}

const originalFetch = globalThis.fetch;

beforeEach(async () => {
  (globalThis as { window?: object }).window ??= {};
  (window as unknown as Record<string, unknown>).__mvMockLatency = false;
  sessionStore.signOut();
  await install();
  _resetNotesStoreForTests();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  sessionStore.signOut();
});

/** Create a `meeting` user-defined type and wait for the store to surface it. */
async function seedMeetingType() {
  const created = await api.notes.create({
    type: "note-type",
    initial_snapshot: { ciphertext: "", nonce: "", associated_data: "", op_count: 0 },
    initial_ops: [],
  });
  const frontmatter = serializeTypeDefinition({
    typeId: "meeting",
    description: "Meeting notes.",
    fields: [
      { name: "date", kind: "date", required: true, default: "today" },
      { name: "attendees", kind: "tags", required: true },
      { name: "project", kind: "text", required: false },
    ],
  });
  await api.notes.updateMetadata(created.note_id, { type: "note-type", frontmatter });
  enableNotesOnClient();
  refetchNotes();
}

describe("NoteRightPane (user-defined types)", () => {
  it("renders a user-defined type's fields from the registry", async () => {
    await seedMeetingType();
    renderPane(() => (
      <NoteRightPane
        type="meeting"
        frontmatter={{ type: "meeting", date: "2026-06-13" }}
        onChange={() => {}}
        onClose={() => {}}
      />
    ));
    // Required field is visible immediately.
    await waitFor(() => expect(screen.getByTestId("field-date")).toBeInTheDocument(), {
      timeout: 3000,
    });
    // attendees is required (list[string] → tags control) and also visible.
    expect(screen.getByTestId("field-attendees")).toBeInTheDocument();
    // The custom type shows up as a selectable option in the picker.
    const picker = screen.getByTestId("field-type") as HTMLSelectElement;
    expect(Array.from(picker.options).map((o) => o.value)).toContain("meeting");
  });

  it("flags a missing required field as a non-blocking warning", async () => {
    await seedMeetingType();
    renderPane(() => (
      <NoteRightPane
        type="meeting"
        // attendees is required but absent → one warning.
        frontmatter={{ type: "meeting", date: "2026-06-13" }}
        onChange={() => {}}
        onClose={() => {}}
      />
    ));
    await waitFor(() => expect(screen.getByTestId("field-warning-attendees")).toBeInTheDocument(), {
      timeout: 3000,
    });
    expect(screen.getByTestId("frontmatter-warning-count").textContent).toContain("1 warning");
  });

  it("surfaces _legacy fields from a previous type", async () => {
    await seedMeetingType();
    renderPane(() => (
      <NoteRightPane
        type="meeting"
        frontmatter={{ type: "meeting", _legacy: JSON.stringify({ status: "accepted" }) }}
        onChange={() => {}}
        onClose={() => {}}
      />
    ));
    await waitFor(
      () => expect(screen.getByTestId("frontmatter-legacy-warning")).toBeInTheDocument(),
      { timeout: 3000 },
    );
    expect(screen.getByTestId("frontmatter-legacy-warning").textContent).toContain("status");
  });
});

/** Create a project note plus a capture that refs it; return the project id. */
async function seedProjectWithReferrer(): Promise<string> {
  const project = await api.notes.create({
    type: "project",
    initial_snapshot: { ciphertext: "", nonce: "", associated_data: "", op_count: 0 },
    initial_ops: [],
  });
  await api.notes.updateMetadata(project.note_id, {
    type: "project",
    path: "Apollo",
    frontmatter: { type: "project", status: "active" },
  });
  const cap = await api.notes.create({
    type: "capture",
    initial_snapshot: { ciphertext: "", nonce: "", associated_data: "", op_count: 0 },
    initial_ops: [],
  });
  await api.notes.updateMetadata(cap.note_id, {
    type: "capture",
    path: "A thought",
    frontmatter: { type: "capture", date: "2026-06-13", project: project.note_id },
  });
  enableNotesOnClient();
  refetchNotes();
  return project.note_id;
}

describe("NoteRightPane (referenced by)", () => {
  it("lists notes whose refs point at this note, and hides the panel otherwise", async () => {
    const projectId = await seedProjectWithReferrer();
    renderPane(() => (
      <NoteRightPane
        type="project"
        noteId={projectId}
        frontmatter={{ type: "project", status: "active" }}
        onChange={() => {}}
        onClose={() => {}}
      />
    ));
    await waitFor(() => expect(screen.getByTestId("referenced-by")).toBeInTheDocument(), {
      timeout: 3000,
    });
    const rows = screen.getAllByTestId("referenced-by-row");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toHaveTextContent("A thought");
  });

  it("omits the panel when no note refs this one", async () => {
    await seedProjectWithReferrer();
    renderPane(() => (
      <NoteRightPane
        type="capture"
        noteId="note-with-no-inbound-refs"
        frontmatter={{ type: "capture", date: "2026-06-13" }}
        onChange={() => {}}
        onClose={() => {}}
      />
    ));
    await waitFor(() => expect(screen.getByTestId("field-date")).toBeInTheDocument(), {
      timeout: 3000,
    });
    expect(screen.queryByTestId("referenced-by")).not.toBeInTheDocument();
  });

  it("shows a read-only origin line resolved to the pairing label", async () => {
    // Authenticated so the pane's pairings lookup resolves the label.
    sessionStore.signIn(SEED_BEARER_TOKEN, SEED_ACCOUNT_NUMBER);
    renderPane(() => (
      <NoteRightPane
        type="capture"
        frontmatter={{}}
        noteId="note-x"
        origin={{
          pairing_id: "pair-001",
          model: "claude-opus-4.8",
          prompt_hint: "scaffolded it",
          session_id: "a4f1e0c2-7d3b-4e19-9c05-3f9a2b1c8e7d",
        }}
        onChange={() => {}}
        onClose={() => {}}
      />
    ));
    // The pairing id resolves async to its human label, not the raw id.
    await waitFor(() =>
      expect(screen.getByTestId("note-origin").textContent).toContain("Claude Code (dev)"),
    );
    const section = screen.getByTestId("note-origin");
    expect(section.textContent).toContain("claude-opus-4.8");
    expect(section.textContent).toContain("scaffolded it");
    // The opaque session id is shortened for display, never shown in full.
    expect(section.textContent).toContain("a4f1e0c2");
    expect(section.textContent).not.toContain("a4f1e0c2-7d3b");
  });

  it("shows the session id on the origin line when the model is absent", async () => {
    sessionStore.signIn(SEED_BEARER_TOKEN, SEED_ACCOUNT_NUMBER);
    renderPane(() => (
      <NoteRightPane
        type="capture"
        frontmatter={{}}
        noteId="note-z"
        origin={{ pairing_id: "pair-001", session_id: "b81d5c93-2f6a-4c07" }}
        onChange={() => {}}
        onClose={() => {}}
      />
    ));
    await waitFor(() =>
      expect(screen.getByTestId("note-origin").textContent).toContain("Claude Code (dev)"),
    );
    expect(screen.getByTestId("note-origin").textContent).toContain("b81d5c93");
  });

  it("renders no origin line when the note has no provenance", () => {
    renderPane(() => (
      <NoteRightPane
        type="capture"
        frontmatter={{}}
        noteId="note-y"
        onChange={() => {}}
        onClose={() => {}}
      />
    ));
    expect(screen.queryByTestId("note-origin")).not.toBeInTheDocument();
  });
});
