/**
 * An export is what someone keeps as a backup, so it must not hand over an empty
 * zip and call that a success because the list of notes failed to load.
 */

import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { ExportCard } from "@/components/account/ExportCard";
import { ApiErrorResponse } from "@/lib/api/errors";
import { _resetNotesStoreForTests, enableNotesOnClient, refetchNotes } from "@/lib/notes/store";
import { sessionStore } from "@/lib/session";
import { transport } from "@/lib/transport";
import { seed } from "../../../support/fake-transport";
import { lockForTest, unlockForTest } from "../../../support/unlock";

beforeEach(async () => {
  sessionStore.signOut();
  lockForTest();
  seed();
  _resetNotesStoreForTests();
  await unlockForTest();
  URL.createObjectURL = vi.fn(() => "blob:x");
  URL.revokeObjectURL = vi.fn();
});

afterEach(() => {
  sessionStore.signOut();
  lockForTest();
});

const click = () => fireEvent.click(screen.getByRole("button", { name: "Download my notes" }));

describe("ExportCard", () => {
  it("downloads nothing when the notes list failed, and works once it is back", async () => {
    const list = vi
      .spyOn(transport.notes, "list")
      .mockRejectedValue(new ApiErrorResponse(502, { code: "server_error", message: "deploying" }));
    onTestFinished(() => list.mockRestore());
    render(() => <ExportCard />);
    enableNotesOnClient();
    await waitFor(() => expect(list).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 20));

    const asked = list.mock.calls.length;
    click();
    await screen.findByText(/Couldn't load your notes, so nothing was exported/);
    expect(URL.createObjectURL).not.toHaveBeenCalled();
    // The click asked for the list again, so it can recover without a reload.
    await waitFor(() => expect(list.mock.calls.length).toBeGreaterThan(asked));

    list.mockRestore();
    refetchNotes();
    await new Promise((resolve) => setTimeout(resolve, 20));
    click();
    await screen.findByText(/^Exported [1-9]\d* notes?/);
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
  });

  it("does not call an export of a list still loading a success", async () => {
    const list = vi.spyOn(transport.notes, "list").mockReturnValue(new Promise(() => {}));
    onTestFinished(() => list.mockRestore());
    render(() => <ExportCard />);
    enableNotesOnClient();
    await waitFor(() => expect(list).toHaveBeenCalled());

    click();
    await screen.findByText(/still loading/);
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  it("says which notes it wrote under another name because they shared a path", async () => {
    await transport.notes.createNote({ body: "one", path: "dupes/plan" });
    await transport.notes.createNote({ body: "two", path: "dupes/Plan" });
    render(() => <ExportCard />);
    enableNotesOnClient();
    refetchNotes();
    await new Promise((resolve) => setTimeout(resolve, 20));
    click();
    await screen.findByText(
      /One note had the same name as another note in the same place, so it was saved as "dupes\/Plan 2"\./,
    );
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
  });

  it("names the first three it wrote under another name, and counts the rest", async () => {
    for (const body of ["1", "2", "3", "4", "5"]) {
      await transport.notes.createNote({ body, path: "plan" });
    }
    render(() => <ExportCard />);
    enableNotesOnClient();
    refetchNotes();
    await new Promise((resolve) => setTimeout(resolve, 20));
    click();
    await screen.findByText(
      /4 notes had the same name as another note in the same place, so they were saved as "plan 2", "plan 3", "plan 4" and 1 more\./,
    );
  });
});
