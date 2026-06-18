import { describe, expect, it, vi } from "vitest";
import type { NoteMetadata } from "@/lib/api/types";
import { applyProjectMigration, planProjectMigration } from "@/lib/notes/project-migration";

function note(partial: Partial<NoteMetadata> & { note_id: string }): NoteMetadata {
  return {
    note_id: partial.note_id,
    type: partial.type ?? "capture",
    title_ciphertext: "x",
    path: partial.path ?? null,
    frontmatter: partial.frontmatter ?? {},
    structure: null,
    created_at: "2026-05-17T00:00:00Z",
    updated_at: "2026-05-17T00:00:00Z",
    deleted_at: partial.deleted_at ?? null,
  };
}

const PROJECT = note({ note_id: "p-mvp", type: "project", path: "projects/mondview-mvp" });

describe("planProjectMigration", () => {
  it("rewrites a free-text project that matches a project note by name", () => {
    const plan = planProjectMigration([
      PROJECT,
      note({ note_id: "d1", type: "decision", frontmatter: { project: "mondview-mvp" } }),
    ]);
    expect(plan.rewrites).toHaveLength(1);
    expect(plan.rewrites[0]).toMatchObject({ noteId: "d1", newProjectId: "p-mvp" });
    expect(plan.unmatched).toHaveLength(0);
  });

  it("reports an unmatched free-text project (no project note by that name)", () => {
    const plan = planProjectMigration([
      PROJECT,
      note({ note_id: "d2", type: "decision", frontmatter: { project: "ghost-proj" } }),
    ]);
    expect(plan.rewrites).toHaveLength(0);
    expect(plan.unmatched).toEqual([
      expect.objectContaining({ noteId: "d2", oldValue: "ghost-proj" }),
    ]);
  });

  it("is idempotent — a value that is already a project id is left alone", () => {
    const plan = planProjectMigration([
      PROJECT,
      note({ note_id: "d3", type: "decision", frontmatter: { project: "p-mvp" } }),
    ]);
    expect(plan.rewrites).toHaveLength(0);
    expect(plan.unmatched).toHaveLength(0);
  });

  it("ignores notes with no project, deleted notes, and project notes themselves", () => {
    const plan = planProjectMigration([
      PROJECT,
      note({ note_id: "d4", type: "decision" }), // no project
      note({
        note_id: "d5",
        type: "decision",
        frontmatter: { project: "mondview-mvp" },
        deleted_at: "2026-06-01T00:00:00Z",
      }),
    ]);
    expect(plan.rewrites).toHaveLength(0);
    expect(plan.unmatched).toHaveLength(0);
  });
});

describe("applyProjectMigration", () => {
  it("re-points project to the resolved id, preserving other frontmatter", async () => {
    const notes = [
      PROJECT,
      note({
        note_id: "d1",
        type: "decision",
        frontmatter: { project: "mondview-mvp", status: "accepted" },
      }),
    ];
    const { rewrites } = planProjectMigration(notes);
    const update = vi.fn().mockResolvedValue(undefined);
    const result = await applyProjectMigration(notes, rewrites, update);

    expect(result).toEqual({ applied: 1, failed: 0 });
    expect(update).toHaveBeenCalledWith("d1", { project: "p-mvp", status: "accepted" });
  });

  it("counts a failed write without aborting the batch", async () => {
    const notes = [
      PROJECT,
      note({ note_id: "a", type: "decision", frontmatter: { project: "mondview-mvp" } }),
      note({ note_id: "b", type: "decision", frontmatter: { project: "mondview-mvp" } }),
    ];
    const { rewrites } = planProjectMigration(notes);
    const update = vi
      .fn()
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValueOnce(undefined);
    const result = await applyProjectMigration(notes, rewrites, update);
    expect(result).toEqual({ applied: 1, failed: 1 });
  });
});
