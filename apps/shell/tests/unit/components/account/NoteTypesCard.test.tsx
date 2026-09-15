/**
 * Integration test: the Settings → Note types panel. Drives off the runtime
 * registry, lets the user pick the default type, and edits/deletes user-defined
 * types through the normal note API (a user-defined type is a `note-type` note).
 */

import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NoteTypesCard } from "@/components/account/NoteTypesCard";
import { _resetNotesDefaultsForTests, readDefaultType } from "@/lib/account/notes-defaults";
import { serializeTypeDefinition } from "@/lib/notes/registry";
import { _resetNotesStoreForTests, enableNotesOnClient, refetchNotes } from "@/lib/notes/store";
import { sessionStore } from "@/lib/session";
import { transport } from "@/lib/transport";
import { install } from "../../../support/fake-engine";
import { chooseOption } from "../../../support/select";
import { lockForTest, unlockForTest } from "../../../support/unlock";

beforeEach(async () => {
  sessionStore.signOut();
  install();
  _resetNotesStoreForTests();
  _resetNotesDefaultsForTests();
  // Creating a note-type note goes through `create_note`, which needs an
  // unlocked vault (the seeded passphrase path, same as the shipped app).
  await unlockForTest();
});

afterEach(() => {
  sessionStore.signOut();
  lockForTest();
  _resetNotesDefaultsForTests();
});

async function seedMeetingType() {
  // A `note-type` note carries its payload in frontmatter and keeps an empty
  // body forever, so it starts as a keyless placeholder (`body: null`).
  const created = await transport.notes.createNote({ type: "note-type", body: null });
  await transport.notes.updateMetadata(created.note_id, {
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
  it("renders the built-in type cards (read-only) but not system types", async () => {
    enableNotesOnClient();
    render(() => <NoteTypesCard />);
    await waitFor(() => expect(screen.getByTestId("type-card-capture")).toBeInTheDocument(), {
      timeout: 3000,
    });
    expect(screen.getByTestId("type-card-decision")).toBeInTheDocument();
    expect(screen.getByTestId("type-card-reference")).toBeInTheDocument();
    // `project` was a built-in and is not any more.
    expect(screen.queryByTestId("type-card-project")).not.toBeInTheDocument();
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
    await chooseOption("note-types-default-select", "decision");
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
    const notes = await transport.notes.list();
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
