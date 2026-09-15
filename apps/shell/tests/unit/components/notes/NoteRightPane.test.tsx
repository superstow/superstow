/**
 * Integration test: the frontmatter form (NoteRightPane) resolves its schema
 * from the runtime type registry, so a user-defined `note-type` note renders
 * its custom fields as readily as the built-ins.
 */

import { MemoryRouter, Route } from "@solidjs/router";
import { render, screen, waitFor, within } from "@solidjs/testing-library";
import type { JSX } from "solid-js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NoteRightPane } from "@/components/notes/NoteRightPane";
import { serializeTypeDefinition } from "@/lib/notes/registry";
import { _resetNotesStoreForTests, enableNotesOnClient, refetchNotes } from "@/lib/notes/store";
import { sessionStore } from "@/lib/session";
import { transport } from "@/lib/transport";
import { install } from "../../../support/fake-engine";
import { withOpenSelect } from "../../../support/select";
import { lockForTest, unlockForTest } from "../../../support/unlock";

// NoteRightPane uses useNavigate (the "Referenced by" rows), so renders need a
// Router context.
function renderPane(component: () => JSX.Element) {
  return render(() => (
    <MemoryRouter>
      <Route path="*" component={component} />
    </MemoryRouter>
  ));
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

/** Create a `meeting` user-defined type and wait for the store to surface it. */
async function seedMeetingType() {
  const created = await transport.notes.createNote({ type: "note-type", body: null });
  const frontmatter = serializeTypeDefinition({
    typeId: "meeting",
    description: "Meeting notes.",
    fields: [
      { name: "date", kind: "date", required: true, default: "today" },
      { name: "attendees", kind: "tags", required: true },
      { name: "project", kind: "text", required: false },
    ],
  });
  await transport.notes.updateMetadata(created.note_id, { type: "note-type", frontmatter });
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
    await withOpenSelect("field-type", (list) => {
      expect(within(list).getByRole("option", { name: "meeting" })).toBeInTheDocument();
    });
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
/**
 * A note with one inbound ref. The ref is `supersedes`, the single-value ref
 * example now that the built-in `project` type and its ref field are gone.
 */
async function seedNoteWithReferrer(): Promise<string> {
  const target = await transport.notes.createNote({ type: "decision", body: null });
  await transport.notes.updateMetadata(target.note_id, {
    path: "Apollo",
    frontmatter: { type: "decision", status: "accepted", date: "2026-06-13" },
  });
  const referrer = await transport.notes.createNote({ type: "decision", body: null });
  await transport.notes.updateMetadata(referrer.note_id, {
    path: "A thought",
    frontmatter: {
      type: "decision",
      status: "accepted",
      date: "2026-06-13",
      supersedes: target.note_id,
    },
  });
  enableNotesOnClient();
  refetchNotes();
  return target.note_id;
}

describe("NoteRightPane (referenced by)", () => {
  it("lists notes whose refs point at this note, and hides the panel otherwise", async () => {
    const targetId = await seedNoteWithReferrer();
    renderPane(() => (
      <NoteRightPane
        type="decision"
        noteId={targetId}
        frontmatter={{ type: "decision", status: "accepted", date: "2026-06-13" }}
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
    await seedNoteWithReferrer();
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
    // desktop wire: the pairings lookup is local and needs no session, so the
    // label resolves straight from the engine.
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
