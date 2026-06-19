import type { Frontmatter, FrontmatterValue } from "@/lib/api/types";
import { displayName, type ImportPlan, type PlannedNote } from "@/lib/notes/markdown-import";

/**
 * Apply an import plan: create each planned note and resolve its frontmatter
 * wikilink refs to note ids. Pure orchestration — crypto and the API are
 * injected (so this is unit-testable and the UI owns the encrypt/create
 * wiring). Best-effort per note: a failure is counted, never aborts the run.
 *
 * Ids are minted up front so refs can resolve against the full set in a single
 * pass (no topological ordering needed). A manifest (sourcePath -> existing id)
 * makes re-import idempotent: a note already present is skipped, not duplicated.
 */

export type ImportApplyDeps = {
  /** Encrypt + create a note under the given id/type with the given body. */
  readonly createNote: (input: { noteId: string; type: string; body: string }) => Promise<void>;
  /** Set a note's path/type/frontmatter (metadata patch). */
  readonly updateMetadata: (
    noteId: string,
    patch: { path: string; type: string; frontmatter: Frontmatter },
  ) => Promise<void>;
  /** Mint a note id (injected for deterministic tests). */
  readonly mintNoteId: () => string;
  /** sourcePath -> existing note id, from a prior export manifest. */
  readonly manifest?: ReadonlyMap<string, string>;
};

export type ImportResult = {
  readonly created: number;
  readonly skipped: number;
  readonly failed: number;
  readonly refsResolved: number;
  readonly failures: ReadonlyArray<{ path: string; message: string }>;
};

/** Resolve a planned note's pending refs to id values against the name map. */
function resolveRefs(
  note: PlannedNote,
  idByName: ReadonlyMap<string, string>,
): { fields: Record<string, FrontmatterValue>; resolved: number } {
  const fields: Record<string, FrontmatterValue> = {};
  let resolved = 0;
  for (const ref of note.pendingRefs) {
    const ids: string[] = [];
    for (const target of ref.targets) {
      const id = idByName.get(target.toLowerCase());
      if (id) {
        ids.push(id);
        resolved++;
      }
    }
    if (ids.length === 0) continue; // unresolved → leave the field unset
    // A multi ref keeps the list; a single ref takes the first resolved id.
    fields[ref.field] = ref.multi ? ids : (ids[0] as string);
  }
  return { fields, resolved };
}

export async function applyImport(plan: ImportPlan, deps: ImportApplyDeps): Promise<ImportResult> {
  // Phase 1 (pure): assign an id to every note — a manifest id when the note was
  // imported before (idempotent), otherwise a fresh one — and index by name.
  const idBySource = new Map<string, string>();
  const idByName = new Map<string, string>();
  for (const note of plan.notes) {
    const existing = deps.manifest?.get(note.sourcePath);
    const id = existing ?? deps.mintNoteId();
    idBySource.set(note.sourcePath, id);
    idByName.set(displayName(note.path).toLowerCase(), id);
  }

  // Phase 2 (effectful, serial, best-effort): create + patch each note.
  let created = 0;
  let skipped = 0;
  let failed = 0;
  let refsResolved = 0;
  const failures: Array<{ path: string; message: string }> = [];

  for (const note of plan.notes) {
    const noteId = idBySource.get(note.sourcePath) as string;
    // Already imported (manifest hit) → skip, don't duplicate.
    if (deps.manifest?.has(note.sourcePath)) {
      skipped++;
      continue;
    }
    const { fields, resolved } = resolveRefs(note, idByName);
    const frontmatter: Frontmatter = { ...note.frontmatter, ...fields };
    try {
      await deps.createNote({ noteId, type: note.type, body: note.body });
      await deps.updateMetadata(noteId, { path: note.path, type: note.type, frontmatter });
      created++;
      refsResolved += resolved;
    } catch (err) {
      failed++;
      failures.push({ path: note.sourcePath, message: errorMessage(err) });
    }
  }

  return { created, skipped, failed, refsResolved, failures };
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}
