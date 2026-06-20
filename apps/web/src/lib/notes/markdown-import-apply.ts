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
  /**
   * Bind a folder to a project note (folderPath -> project note id). Providing
   * this opts the import into auto-promotion: each top-level folder becomes a
   * project. Omit it (e.g. a pure round-trip) to import notes only.
   */
  readonly createBinding?: (folderPath: string, projectNoteId: string) => Promise<void>;
  /** sourcePath -> existing note id, from a prior export manifest. */
  readonly manifest?: ReadonlyMap<string, string>;
  /**
   * Folder paths already bound to a project (from a prior import). Auto-promote
   * leaves these alone so a re-import doesn't mint duplicate projects.
   */
  readonly existingProjectFolders?: ReadonlySet<string>;
};

export type ImportResult = {
  readonly created: number;
  readonly skipped: number;
  readonly failed: number;
  readonly refsResolved: number;
  /** Top-level folders promoted to projects this run. */
  readonly projectsCreated: number;
  readonly failures: ReadonlyArray<{ path: string; message: string }>;
};

/**
 * Unique top-level folder segments across the plan's note paths. A path with no
 * slash is a root file (e.g. `AGENTS`), not a folder, so it's excluded — only
 * real folders become projects.
 */
function topLevelFolders(plan: ImportPlan): string[] {
  const set = new Set<string>();
  for (const note of plan.notes) {
    const slash = note.path.indexOf("/");
    if (slash > 0) set.add(note.path.slice(0, slash));
  }
  return [...set].sort();
}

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

  // Phase 3 (best-effort, opt-in): promote each top-level folder to a project —
  // a `type: project` note plus a folder→project binding. Membership stays
  // derived from the binding (longest-prefix); we never write `project` into
  // each imported note. Idempotent: a folder already bound is left untouched.
  // Skipped entirely when no `createBinding` is provided (e.g. a round-trip).
  let projectsCreated = 0;
  const createBinding = deps.createBinding;
  if (createBinding) {
    for (const folder of topLevelFolders(plan)) {
      if (deps.existingProjectFolders?.has(folder)) continue;
      const projectId = deps.mintNoteId();
      // No rollback: if createBinding fails after the note is created, an empty
      // project note is left behind (counted as a failure). It's harmless — the
      // user's next manual promote of the folder binds to a fresh project — and
      // bounded by the distinct top-level folder count, so no runaway.
      try {
        await deps.createNote({ noteId: projectId, type: "project", body: "" });
        await deps.updateMetadata(projectId, {
          path: folder,
          type: "project",
          frontmatter: { type: "project", status: "active" },
        });
        await createBinding(folder, projectId);
        projectsCreated++;
      } catch (err) {
        failed++;
        failures.push({ path: folder, message: errorMessage(err) });
      }
    }
  }

  return { created, skipped, failed, refsResolved, projectsCreated, failures };
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}
