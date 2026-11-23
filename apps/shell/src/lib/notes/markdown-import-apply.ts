import type { Frontmatter, FrontmatterValue } from "@/lib/api/types";
import {
  displayName,
  IMPORT_RAW_KEY,
  type ImportPlan,
  type PlannedNote,
} from "@/lib/notes/markdown-import";

/**
 * Apply an import plan: create each planned note and resolve its frontmatter
 * wikilink refs to note ids. Pure orchestration — crypto and the API are
 * injected (so this is unit-testable and the UI owns the encrypt/create
 * wiring). Best-effort per note: a failure is counted, never aborts the run.
 *
 * Identity comes from the store, not from here. `createNote` returns the id it
 * assigned and that id is what every later call and every resolved ref uses.
 * The earlier design minted ids up front and told the store to adopt them,
 * which held only for as long as every store agreed to: one of them minted its
 * own instead, so the follow-up metadata patch addressed a note that did not
 * exist and every imported note landed unfiled and untitled.
 *
 * Two passes, because a ref can point at a note that has not been created yet
 * and no ordering fixes that (refs cycle). Pass one writes the notes; pass two
 * links the ones that carry frontmatter refs, which is usually a small tail.
 *
 * A note's path is set when it is created rather than patched on afterwards.
 * That is the difference between a half-finished run leaving notes in the
 * right folders and leaving a heap of unfiled ones.
 */

/** Which pass the run is in — the two cost very different amounts per item. */
export type ImportPhase = "writing" | "linking";

export type ImportProgress = {
  readonly done: number;
  readonly total: number;
  readonly phase: ImportPhase;
  /** The file just handled, as it was named in the import. */
  readonly path: string;
};

export type ImportApplyDeps = {
  /**
   * Encrypt + create a note, filed at `path`. Resolves to the id the store
   * assigned it — the caller does not choose the id.
   */
  readonly createNote: (input: {
    body: string;
    path: string;
    frontmatter: Frontmatter;
  }) => Promise<string>;
  /** Rewrite a note's frontmatter, once its refs resolve to real ids. */
  readonly updateMetadata: (noteId: string, patch: { frontmatter: Frontmatter }) => Promise<void>;
  /** sourcePath -> existing note id, from a prior export manifest. */
  readonly manifest?: ReadonlyMap<string, string>;
  /**
   * Called after each unit of work, whether it was written, skipped or failed.
   *
   * The apply loop is serial by necessity -- each note is a create, awaited --
   * so a real vault takes about a minute of wall clock. Without this the
   * interface has nothing to say for that minute and reads as a hang, which is
   * the worst possible first impression of an import: the one operation where
   * a user is already nervous about what is happening to their notes.
   */
  readonly onProgress?: (progress: ImportProgress) => void;
  /**
   * Stops the run between notes. The note being written when it fires
   * finishes (a create cannot be taken back half way), and nothing after it
   * starts. Notes already written stay.
   */
  readonly signal?: AbortSignal;
};

export type ImportResult = {
  readonly created: number;
  readonly skipped: number;
  readonly failed: number;
  readonly refsResolved: number;
  /** The run was stopped before it finished. */
  readonly stopped: boolean;
  /**
   * One entry per thing that went wrong. May exceed `failed`: a note whose
   * body was written but whose refs failed to link is a real failure to
   * report, and is not a failure to import.
   */
  readonly failures: ReadonlyArray<{ path: string; message: string }>;
  /**
   * Post-run truth, not the plan's estimate: every ref target on a note that
   * exists at the end of the run and never resolved to an id. Entries list the
   * unresolved targets (by their wikilink target name) for each such field.
   * A note whose create failed is not here -- its own failure is in
   * `failures`.
   */
  readonly unresolvedRefs: ReadonlyArray<{
    readonly path: string;
    readonly field: string;
    readonly targets: ReadonlyArray<string>;
  }>;
  /** Notes that exist at the end of the run and carry unmodeled frontmatter. */
  readonly notesWithRaw: number;
};

/** Resolve a planned note's pending refs against the name map. A resolved
 *  target becomes its id; an unresolved one keeps the wikilink as written.
 *  A ref with nothing resolved is left alone entirely, so the create wrote
 *  it and nothing rewrites it. */
function resolveRefs(
  note: PlannedNote,
  idByName: ReadonlyMap<string, string>,
): { fields: Record<string, FrontmatterValue>; resolved: number } {
  const fields: Record<string, FrontmatterValue> = {};
  let resolved = 0;
  for (const ref of note.pendingRefs) {
    const merged: string[] = [];
    let anyResolved = false;
    for (let i = 0; i < ref.targets.length; i++) {
      const target = ref.targets[i] as string;
      const id = idByName.get(target.toLowerCase());
      if (id) {
        merged.push(id);
        anyResolved = true;
        resolved++;
      } else {
        merged.push(ref.rawTargets[i] as string);
      }
    }
    if (!anyResolved) continue; // nothing resolved → the create wrote it as written
    // A multi ref keeps the merged list; a single ref takes the one value.
    fields[ref.field] = ref.multi ? merged : (merged[0] as string);
  }
  return { fields, resolved };
}

export async function applyImport(plan: ImportPlan, deps: ImportApplyDeps): Promise<ImportResult> {
  const idBySource = new Map<string, string>();
  const idByName = new Map<string, string>();

  let created = 0;
  let skipped = 0;
  let failed = 0;
  let refsResolved = 0;
  const failures: Array<{ path: string; message: string }> = [];

  // Notes needing a second pass, known before the first one starts (the plan is
  // pure), so the total is honest from the outset rather than growing.
  const toLink = plan.notes.filter(
    (note) => note.pendingRefs.length > 0 && !deps.manifest?.has(note.sourcePath),
  );

  const total = plan.notes.length + toLink.length;
  let done = 0;
  const tick = (phase: ImportPhase, note: PlannedNote) =>
    deps.onProgress?.({ done: ++done, total, phase, path: note.sourcePath });

  // Pass 1 — write every note, filed, and record the id the store assigned so
  // refs have something real to point at.
  const stopped = () => deps.signal?.aborted === true;
  for (const note of plan.notes) {
    if (stopped()) break;
    const existing = deps.manifest?.get(note.sourcePath);
    if (existing !== undefined) {
      // Already imported → don't duplicate, but its id still has to be
      // reachable by name or refs pointing at it silently drop.
      idBySource.set(note.sourcePath, existing);
      idByName.set(displayName(note.path).toLowerCase(), existing);
      skipped++;
      tick("writing", note);
      continue;
    }
    try {
      const noteId = await deps.createNote({
        body: note.body,
        path: note.path,
        frontmatter: note.frontmatter,
      });
      idBySource.set(note.sourcePath, noteId);
      idByName.set(displayName(note.path).toLowerCase(), noteId);
      created++;
    } catch (err) {
      failed++;
      failures.push({ path: note.sourcePath, message: errorMessage(err) });
    }
    // Reported for every note, including a failed one: progress that stalls on
    // the first failure would be a worse lie than no progress at all.
    tick("writing", note);
  }

  // Pass 2 — link frontmatter refs, now that every id is known.
  for (const note of toLink) {
    if (stopped()) break;
    const noteId = idBySource.get(note.sourcePath);
    if (noteId === undefined) {
      tick("linking", note); // its create failed and was already counted
      continue;
    }
    const { fields, resolved } = resolveRefs(note, idByName);
    if (resolved === 0) {
      tick("linking", note); // nothing resolved → the create already wrote the truth
      continue;
    }
    try {
      await deps.updateMetadata(noteId, { frontmatter: { ...note.frontmatter, ...fields } });
      refsResolved += resolved;
    } catch (err) {
      // The note itself is in and filed; only its links are missing.
      failures.push({ path: note.sourcePath, message: `links not set: ${errorMessage(err)}` });
    }
    tick("linking", note);
  }

  // Post-run truth, not the plan's estimate. Every target on a note that
  // exists at the end of the run, which never resolved to an id. A note whose
  // create failed is not here; its own failure is in the list above.
  const unresolvedRefs: Array<{ path: string; field: string; targets: string[] }> = [];
  let notesWithRaw = 0;
  for (const note of plan.notes) {
    if (!idBySource.has(note.sourcePath)) continue;
    if (note.frontmatter[IMPORT_RAW_KEY] !== undefined) notesWithRaw++;
    for (const ref of note.pendingRefs) {
      const targets: string[] = [];
      for (const target of ref.targets) {
        if (!idByName.has(target.toLowerCase())) targets.push(target);
      }
      if (targets.length > 0) {
        unresolvedRefs.push({ path: note.sourcePath, field: ref.field, targets });
      }
    }
  }

  return {
    created,
    skipped,
    failed,
    refsResolved,
    stopped: stopped(),
    failures,
    unresolvedRefs,
    notesWithRaw,
  };
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}
