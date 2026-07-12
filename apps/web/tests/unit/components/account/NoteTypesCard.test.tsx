/**
 * Integration test: the Settings → Note types panel. Drives off the runtime
 * registry, lets the user pick the default type, and edits/deletes user-defined
 * types through the normal note API (a user-defined type is a `note-type` note).
 */

import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NoteTypesCard } from "@/components/account/NoteTypesCard";
import { _resetNotesDefaultsForTests, readDefaultType } from "@/lib/account/notes-defaults";
import { api } from "@/lib/api/client";
import { install } from "@/lib/api/mock/install";
import { serializeTypeDefinition } from "@/lib/notes/registry";
import { _resetNotesStoreForTests, enableNotesOnClient, refetchNotes } from "@/lib/notes/store";
import { sessionStore } from "@/lib/session";

const originalFetch = globalThis.fetch;

beforeEach(async () => {
  (globalThis as { window?: object }).window ??= {};
  (window as unknown as Record<string, unknown>).__mvMockLatency = false;
  sessionStore.signOut();
  await install();
  _resetNotesStoreForTests();
  _resetNotesDefaultsForTests();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  sessionStore.signOut();
  _resetNotesDefaultsForTests();
});

async function seedMeetingType() {
  const created = await api.notes.create({
    type: "note-type",
    initial_snapshot: { ciphertext: "", nonce: "", associated_data: "", op_count: 0 },
    initial_ops: [],
  });
  await api.notes.updateMetadata(created.note_id, {
    type: "note-type",
    frontmatter: serializeTypeDefinition({
      typeId: "meeting",
      description: "Meeting notes.",
      fields: [{ name: "date", kind: "date", required: true }],
    }),
  });
  enableNotesOnClient();
  refetchNotes();
  return created.note_id;
}

describe("NoteTypesCard", () => {
  it("renders the four built-in type cards (read-only) but not system types", async () => {
    enableNotesOnClient();
    render(() => <NoteTypesCard />);
    await waitFor(() => expect(screen.getByTestId("type-card-capture")).toBeInTheDocument(), {
      timeout: 3000,
    });
    expect(screen.getByTestId("type-card-decision")).toBeInTheDocument();
    expect(screen.getByTestId("type-card-project")).toBeInTheDocument();
    expect(screen.getByTestId("type-card-reference")).toBeInTheDocument();
    // System types never surface in the panel.
    expect(screen.queryByTestId("type-card-composer")).not.toBeInTheDocument();
    expect(screen.queryByTestId("type-card-note-type")).not.toBeInTheDocument();
    // Built-ins have no Delete control.
    expect(screen.queryByTestId("type-delete-capture")).not.toBeInTheDocument();
  });

  it("persists the default-for-new-notes selection", async () => {
    enableNotesOnClient();
    render(() => <NoteTypesCard />);
    await waitFor(() =>
      expect(screen.getByTestId("note-types-default-select")).toBeInTheDocument(),
    );
    fireEvent.change(screen.getByTestId("note-types-default-select"), {
      target: { value: "decision" },
    });
    expect(readDefaultType()).toBe("decision");
  });

  it("shows a user-defined type with a Delete control", async () => {
    await seedMeetingType();
    render(() => <NoteTypesCard />);
    await waitFor(() => expect(screen.getByTestId("type-card-meeting")).toBeInTheDocument(), {
      timeout: 3000,
    });
    expect(screen.getByTestId("type-delete-meeting")).toBeInTheDocument();
  });

  it("creates a new custom type through the note API", async () => {
    enableNotesOnClient();
    render(() => <NoteTypesCard />);
    await waitFor(() => expect(screen.getByTestId("note-types-add")).toBeInTheDocument());
    fireEvent.click(screen.getByTestId("note-types-add"));

    fireEvent.input(screen.getByTestId("note-types-editor-id"), { target: { value: "errand" } });
    fireEvent.click(screen.getByTestId("note-types-editor-add-field"));
    const nameInput = screen.getAllByPlaceholderText("name")[0] as HTMLInputElement;
    fireEvent.input(nameInput, { target: { value: "due" } });
    fireEvent.click(screen.getByTestId("note-types-editor-save"));

    await waitFor(() => expect(screen.getByTestId("type-card-errand")).toBeInTheDocument(), {
      timeout: 3000,
    });
    // The backing note-type note exists in the vault.
    const notes = await api.notes.list();
    expect(notes.some((n) => n.type === "note-type" && n.frontmatter.type_id === "errand")).toBe(
      true,
    );
  });

  it("rejects an invalid type id without saving", async () => {
    enableNotesOnClient();
    render(() => <NoteTypesCard />);
    await waitFor(() => expect(screen.getByTestId("note-types-add")).toBeInTheDocument());
    fireEvent.click(screen.getByTestId("note-types-add"));
    fireEvent.input(screen.getByTestId("note-types-editor-id"), { target: { value: "Bad Id!" } });
    fireEvent.click(screen.getByTestId("note-types-editor-save"));
    expect(screen.getByRole("alert")).toBeInTheDocument();
  });
});
