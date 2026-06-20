/**
 * Integration test: Settings → Folders & projects. Offers the user's real
 * folders to bind to a project, persisting through the folder-projects API.
 */

import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FoldersAndProjectsCard } from "@/components/account/FoldersAndProjectsCard";
import { api } from "@/lib/api/client";
import { install } from "@/lib/api/mock/install";
import { clearContentKey, setContentKey } from "@/lib/crypto";
import { _resetNotesStoreForTests, enableNotesOnClient, refetchNotes } from "@/lib/notes/store";
import { clearBearer } from "@/lib/session";

const originalFetch = globalThis.fetch;

beforeEach(async () => {
  (globalThis as { window?: object }).window ??= {};
  (window as unknown as Record<string, unknown>).__mvMockLatency = false;
  clearBearer();
  await install();
  // Promoting a folder mints + encrypts a project note, so the notes must be
  // unlocked (a fixed test key is fine — the mock never decrypts).
  setContentKey(new Uint8Array(32).fill(0xaa));
  _resetNotesStoreForTests();
  enableNotesOnClient();
  refetchNotes();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  clearContentKey();
  clearBearer();
});

describe("FoldersAndProjectsCard", () => {
  it("lists the user's folders derived from note paths", async () => {
    render(() => <FoldersAndProjectsCard />);
    await waitFor(() => expect(screen.getByText("captures")).toBeInTheDocument(), {
      timeout: 3000,
    });
    expect(screen.getByText("decisions")).toBeInTheDocument();
    expect(screen.getByText("projects")).toBeInTheDocument();
  });

  it("binds a folder to the seeded project and persists it", async () => {
    render(() => <FoldersAndProjectsCard />);
    const select = await waitFor(
      () => screen.getByRole("combobox", { name: /project for folder captures/i }),
      { timeout: 3000 },
    );
    // The seed carries one project note (Mondview MVP, note-003).
    fireEvent.change(select, { target: { value: "note-003" } });
    await waitFor(async () =>
      expect(await api.folders.projects.list()).toEqual([
        { folder_path: "captures", project_note_id: "note-003" },
      ]),
    );
  });

  it("reflects an existing binding and clears it on 'Not a project'", async () => {
    await api.folders.projects.upsert("decisions", "note-003");
    render(() => <FoldersAndProjectsCard />);
    const select = (await waitFor(
      () => screen.getByRole("combobox", { name: /project for folder decisions/i }),
      { timeout: 3000 },
    )) as HTMLSelectElement;
    await waitFor(() => expect(select.value).toBe("note-003"));

    fireEvent.change(select, { target: { value: "" } });
    await waitFor(async () => expect(await api.folders.projects.list()).toEqual([]));
  });

  it("promotes a folder to a brand-new project", async () => {
    render(() => <FoldersAndProjectsCard />);
    const select = await waitFor(
      () => screen.getByRole("combobox", { name: /project for folder captures/i }),
      { timeout: 3000 },
    );
    fireEvent.change(select, { target: { value: "__new__" } });
    // A new binding appears, pointing at a freshly minted project note.
    await waitFor(async () => {
      const bound = await api.folders.projects.list();
      expect(bound).toHaveLength(1);
      expect(bound[0]?.folder_path).toBe("captures");
    });
    const bound = await api.folders.projects.list();
    const created = bound[0]?.project_note_id ?? "";
    const notes = await api.notes.list();
    expect(notes.find((n) => n.note_id === created)?.type).toBe("project");
  });
});
