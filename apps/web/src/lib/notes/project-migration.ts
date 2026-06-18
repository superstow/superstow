import type { Frontmatter, NoteMetadata } from "@/lib/api/types";
import { noteDisplayName } from "@/lib/notes/display-name";

/**
 * One-time migration of legacy free-text `project` frontmatter into the
 * id-based references Stage 3 expects. A note whose `project` is already a known
 * project-note id is left alone (so the migration is idempotent); a free-text
 * value is matched to a project note by display name. Unmatched values are
 * reported, not mutated — validation flags them as `unknown_ref` so the user can
 * fix or create the project by hand. Pure planning; mutation is a separate step.
 */

export type ProjectRewrite = {
  readonly noteId: string;
  readonly noteName: string;
  readonly oldValue: string;
  readonly newProjectId: string;
  readonly newProjectName: string;
};

export type ProjectUnmatched = {
  readonly noteId: string;
  readonly noteName: string;
  readonly oldValue: string;
};

export type ProjectMigrationPlan = {
  readonly rewrites: ReadonlyArray<ProjectRewrite>;
  readonly unmatched: ReadonlyArray<ProjectUnmatched>;
};

/** Classify every note's legacy `project` value as a rewrite or unmatched. */
export function planProjectMigration(notes: ReadonlyArray<NoteMetadata>): ProjectMigrationPlan {
  const projectIds = new Set<string>();
  const projectByName = new Map<string, NoteMetadata>();
  for (const n of notes) {
    if (n.type === "project" && n.deleted_at === null) {
      projectIds.add(n.note_id);
      // Most-recent definition wins a duplicate display name (deterministic enough).
      projectByName.set(noteDisplayName(n).trim().toLowerCase(), n);
    }
  }

  const rewrites: ProjectRewrite[] = [];
  const unmatched: ProjectUnmatched[] = [];
  for (const n of notes) {
    if (n.deleted_at !== null || n.type === "project") continue;
    const value = n.frontmatter.project;
    if (typeof value !== "string" || value.length === 0) continue;
    if (projectIds.has(value)) continue; // already an id → already migrated

    const match = projectByName.get(value.trim().toLowerCase());
    if (match) {
      rewrites.push({
        noteId: n.note_id,
        noteName: noteDisplayName(n),
        oldValue: value,
        newProjectId: match.note_id,
        newProjectName: noteDisplayName(match),
      });
    } else {
      unmatched.push({ noteId: n.note_id, noteName: noteDisplayName(n), oldValue: value });
    }
  }
  return { rewrites, unmatched };
}

/**
 * Apply the rewrites: re-point each note's `project` at the resolved id, leaving
 * the rest of its frontmatter intact. `update` persists one note's frontmatter
 * (injected so this is testable). Best-effort: a failed write is counted, not
 * thrown, so one bad note doesn't abort the batch.
 *
 * Note: metadata writes replace frontmatter wholesale (no version token), so we
 * spread the passed-in snapshot and override `project`. If a note's frontmatter
 * changed between planning and applying, the migration is last-write-wins for
 * that note — acceptable for a one-time, user-triggered settings action.
 */
export async function applyProjectMigration(
  notes: ReadonlyArray<NoteMetadata>,
  rewrites: ReadonlyArray<ProjectRewrite>,
  update: (noteId: string, frontmatter: Frontmatter) => Promise<void>,
): Promise<{ applied: number; failed: number }> {
  const byId = new Map(notes.map((n) => [n.note_id, n]));
  let applied = 0;
  let failed = 0;
  for (const r of rewrites) {
    const note = byId.get(r.noteId);
    if (!note) {
      failed++;
      continue;
    }
    try {
      await update(r.noteId, { ...note.frontmatter, project: r.newProjectId });
      applied++;
    } catch {
      failed++;
    }
  }
  return { applied, failed };
}
