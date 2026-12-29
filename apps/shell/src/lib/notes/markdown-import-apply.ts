import { ApiErrorResponse, errorText } from "@/lib/api/errors";
import type { Frontmatter } from "@/lib/api/types";
import { pushInto } from "@/lib/collections";
import { isAbort, isServerError, retryDelayMs, waitForNetwork } from "@/lib/notes/import-retry";
import { frontmatterLinks, type LinkNote, linkIndex, resolveLink } from "@/lib/notes/links";
import {
  hasUnmodeledFrontmatter,
  type ImportPlan,
  type PlannedNote,
  resolvedTextLinks,
} from "@/lib/notes/markdown-import";
import { nextFreePath, TakenPaths } from "@/lib/notes/paths";
import type { CreateAttempt } from "@/lib/transport/types";

/**
 * Apply an import plan: create each planned note, filed, with its frontmatter
 * as written. Links in frontmatter are stored as written and resolve by name
 * wherever they are read, so there is nothing to convert and no second pass:
 * a run that stops leaves every note it wrote whole. Pure orchestration:
 * crypto and the API are injected (so this is unit-testable and the UI owns
 * the encrypt/create wiring). Best-effort per note: a failure is counted,
 * never aborts the run.
 *
 * Identity comes from the store, not from here. `createNote` returns the id it
 * assigned and that id is what every later call uses.
 * The earlier design minted ids up front and told the store to adopt them,
 * which held only for as long as every store agreed to: one of them minted its
 * own instead, so the follow-up metadata patch addressed a note that did not
 * exist and every imported note landed unfiled and untitled.
 *
 * A note's path is set when it is created rather than patched on afterwards.
 * That is the difference between a half-finished run leaving notes in the
 * right folders and leaving a heap of unfiled ones.
 *
 * A network error is not a note's failure. A run that met one used to fail
 * every note left, a few milliseconds each, and call itself complete before
 * the network came back. Now the run waits and tries the same note again (see
 * `import-retry.ts`), and only a refusal of one note is that note's failure.
 * The tries of one create share an attempt, so a create that landed with no
 * answer is found on the next try rather than made twice.
 */

export type ImportProgress = {
  readonly done: number;
  readonly total: number;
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
    /** The same object on every try of this note's create. */
    attempt: CreateAttempt;
  }) => Promise<string>;
  /**
   * The vault's notes once the run is done, created ones included, to tell
   * which links point at no note at all. Absent, or failing, only this run's
   * notes and the ones the manifest matched are known.
   */
  readonly listVault?: () => Promise<ReadonlyArray<LinkNote>>;
  /**
   * The paths of the live notes in the vault before the run, read once as it
   * starts. A note whose path one of them has, compared ignoring case, is made
   * under the next free name instead. Absent, or failing, only the clashes
   * within this run are seen; the vault mends any other when it next opens.
   */
  readonly existingPaths?: () => Promise<Iterable<string | null>>;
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
   * starts. Notes already written stay. A wait for the network ends at once.
   */
  readonly signal?: AbortSignal;
  /** Told when the run starts waiting for the network, and when it stops. */
  readonly onWaiting?: (waiting: boolean) => void;
  /** Wait before trying again; `waitForNetwork` unless a test stands in. It
   *  ends early when `signal` aborts. */
  readonly wait?: (ms: number, signal?: AbortSignal) => Promise<void>;
};

/** A note that did not import, when nothing this app wrote says why. */
const IMPORT_FAILED_MESSAGE = "Couldn't import this note.";

/** What a note the run stopped on, after a try that may have landed, is
 *  reported with: it may be there, and this run cannot say. */
export const UNCONFIRMED_MESSAGE =
  "The import stopped before the server confirmed this note. It may be in your notes.";

/** The run stopped while a try of its own was unsettled: it got no answer,
 *  or was aborted, so it may or may not have landed. */
class StoppedMidway extends Error {
  constructor() {
    super("stopped");
  }
}

export type ImportResult = {
  readonly created: number;
  readonly skipped: number;
  readonly failed: number;
  /** Links on the notes this run created, in frontmatter or text, that resolve
   *  to a note. */
  readonly refsResolved: number;
  /** The run was stopped before it finished. */
  readonly stopped: boolean;
  /** One entry per note that went wrong. */
  readonly failures: ReadonlyArray<{ path: string; message: string }>;
  /**
   * Links on the notes this run created that point at no note in the vault,
   * by note and key. A note whose create failed is not here (its own failure
   * is in `failures`), and nor is one the manifest skipped, which this run did
   * not write.
   */
  readonly unresolvedRefs: ReadonlyArray<RefTargets>;
  /** Notes this run created that carry unmodeled frontmatter. */
  readonly notesWithRaw: number;
  /** Files the plan left out before the run (a size or name that can't be
   *  stored), carried over so the result does not forget them. */
  readonly notImported: number;
  /** Notes made under the next free name, because a note already had the
   *  path: the file as it was named in the import, and where it went. */
  readonly renamed: ReadonlyArray<ImportRename>;
};

/** A note this run made under another name than its file gave. */
export type ImportRename = { readonly path: string; readonly as: string };

/** The link targets under one frontmatter key on one note. */
export type RefTargets = {
  readonly path: string;
  readonly field: string;
  readonly targets: ReadonlyArray<string>;
};

export async function applyImport(plan: ImportPlan, deps: ImportApplyDeps): Promise<ImportResult> {
  const idBySource = new Map<string, string>();

  let created = 0;
  let skipped = 0;
  let failed = 0;
  const failures: Array<{ path: string; message: string }> = [];

  const total = plan.notes.length;
  let done = 0;
  const tick = (note: PlannedNote) =>
    deps.onProgress?.({ done: ++done, total, path: note.sourcePath });

  const stopped = () => deps.signal?.aborted === true;
  // Set when a try came back aborted without the run being told to stop: the
  // run ends there all the same, and says it stopped.
  let brokeOff = false;
  const halted = () => brokeOff || stopped();
  const wait = deps.wait ?? waitForNetwork;
  let waiting = false;
  const setWaiting = (now: boolean) => {
    if (waiting === now) return;
    waiting = now;
    deps.onWaiting?.(now);
  };

  /**
   * Run `call` until it answers or is refused, waiting out the network
   * between tries. Throws `StoppedMidway` when the run is stopped while a try
   * is unsettled, so the caller can tell that from a refusal.
   */
  async function persist<T>(call: () => Promise<T>): Promise<T> {
    let serverErrors = 0;
    for (let tries = 0; ; tries++) {
      try {
        const answer = await call();
        setWaiting(false);
        return answer;
      } catch (err) {
        // An aborted request, like one with no answer, may have landed. And
        // an error of this page's own as the run stops (the vault locking
        // under it) is the stop's, not the note's.
        if (isAbort(err) || (stopped() && !(err instanceof ApiErrorResponse))) {
          throw new StoppedMidway();
        }
        const delay = retryDelayMs(err, tries, serverErrors);
        if (isServerError(err)) serverErrors++;
        if (delay === null) {
          setWaiting(false);
          throw err; // refused: this one's failure, even as the run stops
        }
        if (stopped()) throw new StoppedMidway();
        setWaiting(true);
        await wait(delay, deps.signal);
        if (stopped()) throw new StoppedMidway();
      }
    }
  }

  // The paths already taken: the vault's live notes, then each note this run
  // makes. Read inside the run so a wait for the network covers it too.
  const taken = new TakenPaths();
  if (deps.existingPaths) {
    try {
      const existing = deps.existingPaths;
      for (const path of await persist(() => existing())) if (path) taken.add(path);
    } catch (err) {
      if (err instanceof StoppedMidway) brokeOff = true;
      // Otherwise only this run's own clashes are seen; the vault mends the
      // rest when it next opens.
    }
  }
  // Every path the import names, held from the start: a note that has to take
  // another name never takes one a later file has, which clashed with nothing.
  const named = new TakenPaths(plan.notes.map((n) => n.path));
  // Where each note this run made landed, by source path.
  const landedAt = new Map<string, string>();
  const renamed: ImportRename[] = [];

  // Write every note, filed, and record the id the store assigned.
  const createdHere = new Set<string>();
  for (const note of plan.notes) {
    if (halted()) break;
    const existing = deps.manifest?.get(note.sourcePath);
    if (existing !== undefined) {
      // Already imported: don't duplicate it.
      idBySource.set(note.sourcePath, existing);
      skipped++;
      tick(note);
      continue;
    }
    const attempt: CreateAttempt = {};
    const path = taken.has(note.path)
      ? nextFreePath(note.path, (p) => taken.has(p) || named.has(p))
      : note.path;
    try {
      const noteId = await persist(() =>
        deps.createNote({
          body: note.body,
          path,
          frontmatter: note.frontmatter,
          attempt,
        }),
      );
      idBySource.set(note.sourcePath, noteId);
      createdHere.add(note.sourcePath);
      created++;
      taken.add(path);
      landedAt.set(note.sourcePath, path);
      if (path !== note.path) renamed.push({ path: note.sourcePath, as: path });
    } catch (err) {
      if (err instanceof StoppedMidway) {
        failures.push({ path: note.sourcePath, message: UNCONFIRMED_MESSAGE });
        brokeOff = true;
        break;
      }
      failed++;
      failures.push({ path: note.sourcePath, message: errorText(err, IMPORT_FAILED_MESSAGE) });
    }
    // Reported for every note, including a failed one: progress that stalls on
    // the first failure would be a worse lie than no progress at all.
    tick(note);
  }

  // Post-run: which links on the notes this run created resolve, against the
  // vault as it now stands, or what this run knows of it.
  const known = new Map<string, LinkNote>();
  for (const note of plan.notes) {
    const noteId = idBySource.get(note.sourcePath);
    if (noteId !== undefined) {
      const path = landedAt.get(note.sourcePath) ?? note.path;
      known.set(noteId, { note_id: noteId, path, deleted_at: null });
    }
  }
  if (deps.listVault && !deps.signal?.aborted) {
    try {
      for (const note of await deps.listVault()) known.set(note.note_id, note);
    } catch {
      // What this run knows is enough to count by.
    }
  }
  const index = linkIndex([...known.values()]);
  let refsResolved = 0;
  const unresolvedRefs: RefTargets[] = [];
  let notesWithRaw = 0;
  for (const note of plan.notes) {
    if (!createdHere.has(note.sourcePath)) continue;
    if (hasUnmodeledFrontmatter(note)) notesWithRaw++;
    const missing = new Map<string, string[]>();
    const from = landedAt.get(note.sourcePath) ?? note.path;
    refsResolved += resolvedTextLinks(note.body, from, index);
    for (const { key, link } of frontmatterLinks(note.frontmatter)) {
      if (resolveLink(link.target, from, index)) {
        refsResolved++;
        continue;
      }
      pushInto(missing, key, link.target);
    }
    for (const [field, targets] of missing) {
      unresolvedRefs.push({ path: note.sourcePath, field, targets });
    }
  }

  return {
    created,
    skipped,
    failed,
    refsResolved,
    stopped: halted(),
    failures,
    unresolvedRefs,
    notesWithRaw,
    notImported: plan.stats.notImported,
    renamed,
  };
}
