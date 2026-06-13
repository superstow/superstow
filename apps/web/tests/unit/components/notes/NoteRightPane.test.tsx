/**
 * Integration test: the frontmatter form (NoteRightPane) resolves its schema
 * from the runtime type registry, so a user-defined `note-type` note renders
 * its custom fields as readily as the built-ins.
 */

import { render, screen, waitFor } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NoteRightPane } from "@/components/notes/NoteRightPane";
import { api } from "@/lib/api/client";
import { install } from "@/lib/api/mock/install";
import { serializeTypeDefinition } from "@/lib/notes/registry";
import { _resetNotesStoreForTests, enableNotesOnClient, refetchNotes } from "@/lib/notes/store";
import { clearBearer } from "@/lib/session";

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
    render(() => (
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
    render(() => (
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
    render(() => (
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
