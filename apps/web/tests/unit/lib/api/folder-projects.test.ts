import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { api } from "@/lib/api/client";
import { ApiErrorResponse } from "@/lib/api/errors";
import { install } from "@/lib/api/mock/install";
import { clearBearer } from "@/lib/session";

// The seeded mock account carries one project note (Mondview MVP).
const PROJECT_NOTE_ID = "note-003";
// A non-project note from the same seed (a decision).
const NON_PROJECT_NOTE_ID = "note-002";

const originalFetch = globalThis.fetch;

beforeEach(async () => {
  (globalThis as { window?: object }).window ??= {};
  (window as unknown as Record<string, unknown>).__mvMockLatency = false;
  await install();
  clearBearer();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  clearBearer();
});

describe("folder projects API", () => {
  it("starts empty, upserts, lists, and deletes a binding", async () => {
    expect(await api.folders.projects.list()).toEqual([]);

    const created = await api.folders.projects.upsert("team", PROJECT_NOTE_ID);
    expect(created).toEqual({ folder_path: "team", project_note_id: PROJECT_NOTE_ID });

    const listed = await api.folders.projects.list();
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ folder_path: "team", project_note_id: PROJECT_NOTE_ID });

    await api.folders.projects.delete("team");
    expect(await api.folders.projects.list()).toEqual([]);
  });

  it("upsert re-targets an existing folder without duplicating it", async () => {
    await api.folders.projects.upsert("team", PROJECT_NOTE_ID);
    await api.folders.projects.upsert("team", PROJECT_NOTE_ID);
    expect(await api.folders.projects.list()).toHaveLength(1);
  });

  it("rejects a binding to a missing note", async () => {
    await expect(api.folders.projects.upsert("team", "note-missing")).rejects.toMatchObject({
      code: "invalid_input",
    });
  });

  it("rejects a binding to a non-project note", async () => {
    await expect(api.folders.projects.upsert("team", NON_PROJECT_NOTE_ID)).rejects.toBeInstanceOf(
      ApiErrorResponse,
    );
  });

  it("rejects a binding to a soft-deleted project note", async () => {
    await api.notes.delete(PROJECT_NOTE_ID); // soft-delete the only project note
    await expect(api.folders.projects.upsert("team", PROJECT_NOTE_ID)).rejects.toMatchObject({
      code: "invalid_input",
    });
  });

  it("rejects an invalid folder path", async () => {
    await expect(
      api.folders.projects.upsert("/leading-slash", PROJECT_NOTE_ID),
    ).rejects.toBeInstanceOf(ApiErrorResponse);
  });

  it("404s when deleting a folder that isn't bound", async () => {
    await expect(api.folders.projects.delete("never-set")).rejects.toMatchObject({
      code: "not_found",
    });
  });

  it("deletes a binding whose path contains slashes (wildcard route)", async () => {
    await api.folders.projects.upsert("team/beta", PROJECT_NOTE_ID);
    await api.folders.projects.delete("team/beta");
    expect(await api.folders.projects.list()).toEqual([]);
  });
});
