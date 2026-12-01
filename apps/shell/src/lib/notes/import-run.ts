/**
 * The import that is running, held outside the Import card.
 *
 * Locking the vault leaves the page, and the card with it. When the card held
 * the run, its result went too: after unlocking, the card was back at its
 * start with no word of the notes it had made. So the run lives here, and the
 * card shows whatever this holds when it mounts.
 *
 * While a run goes, this also keeps it going: the idle lock is held off (it
 * reads `importHoldsIdleLock`), the screen is kept awake, and leaving the page
 * asks first. If the vault locks anyway, `endSession` stops the run here: the
 * request in flight is aborted and nothing after it starts, and the result is
 * kept for the same account to see once it unlocks. Signing out or deleting
 * the account keeps nothing (`discardImport`): nobody can come back for it.
 */

import { createSignal } from "solid-js";
import { refreshBillingSummary } from "@/lib/billing/use-billing-summary";
import { type ExportManifest, manifestToImportMap } from "@/lib/notes/markdown-export";
import type { ImportPlan } from "@/lib/notes/markdown-import";
import {
  applyImport,
  type ImportProgress,
  type ImportResult,
} from "@/lib/notes/markdown-import-apply";
import { refetchNotes } from "@/lib/notes/store";
import * as sessionStore from "@/lib/session/store";
import { transport } from "@/lib/transport";
import { holdScreenAwake } from "@/lib/wake-lock";

/** What an import was started from: the reviewed plan and where it came from. */
export type ImportSource = {
  readonly plan: ImportPlan;
  readonly sourceName: string;
  readonly manifest: ExportManifest | null;
  /** Markdown files left out for being in a hidden folder. */
  readonly hidden: number;
};

export type ActiveImport = ImportSource & {
  readonly progress: ImportProgress;
  /** Paused until the network answers again. */
  readonly waiting: boolean;
};

export type FinishedImport = {
  readonly result: ImportResult;
  readonly hidden: number;
  /** The vault locked under it, which is what stopped it. */
  readonly locked: boolean;
  /** Whose vault it wrote to: another account signing in here sees nothing. */
  readonly accountId: string | null;
};

const [active, setActive] = createSignal<ActiveImport | null>(null);
const [finished, setFinished] = createSignal<FinishedImport | null>(null);

/** The run this holds, so a run that ends after a newer one began (a test's
 *  reset) does not overwrite the newer one's state. */
let current: object | null = null;
/** Stop: no note after the one in hand starts. */
let stopping: AbortController | null = null;
/** Cancel: the request in flight is aborted too. Only a lock does this. */
let cancelling: AbortController | null = null;

/** The running import, or null. Reactive. */
export const activeImport = active;

/** Whether an import is running. Reactive. */
export function importRunning(): boolean {
  return active() !== null;
}

/**
 * Whether a running import holds the idle lock off: while it makes progress,
 * not while it waits for the network. A device left alone with the network
 * gone must still lock in time; the import then stops and its result is kept.
 */
export function importHoldsIdleLock(): boolean {
  const a = active();
  return a !== null && !a.waiting;
}

/** The last run's result, if it is `accountId`'s (the signed-in account by
 *  default) and the card has not been done with it. Reactive. */
export function finishedImport(
  accountId: string | null = sessionStore.accountId(),
): FinishedImport | null {
  const f = finished();
  return f !== null && f.accountId === accountId ? f : null;
}

/** The card has shown the result and the person moved on. */
export function clearFinishedImport(): void {
  setFinished(null);
}

/** Stop the run after the note in hand. */
export function stopImport(): void {
  stopping?.abort();
}

/** The vault is locking: abort the request in flight and stop. */
export function stopImportForLock(): void {
  cancelling?.abort();
  stopping?.abort();
}

/**
 * Signing out: stop as a lock does, but keep nothing. The result holds note
 * paths and names in plaintext, and after a sign-out or an account deletion
 * nobody can unlock to see it. A run still settling finds itself no longer
 * current and records nothing.
 */
export function discardImport(): void {
  stopImportForLock();
  current = null;
  stopping = null;
  cancelling = null;
  setActive(null);
  setFinished(null);
}

/**
 * Run an import. One at a time: a second call while one runs does nothing.
 * Resolves when it has ended, its result in `finishedImport`.
 */
export async function startImport(
  source: ImportSource,
  opts: { readonly accountId?: string | null } = {},
): Promise<void> {
  if (active() !== null) return;
  const accountId = opts.accountId !== undefined ? opts.accountId : sessionStore.accountId();
  const run = {};
  const stop = new AbortController();
  const cancel = new AbortController();
  current = run;
  stopping = stop;
  cancelling = cancel;
  setFinished(null);
  setActive({
    ...source,
    progress: { done: 0, total: source.plan.notes.length, path: "" },
    waiting: false,
  });
  const letGo = holdWhileRunning();
  try {
    const result = await applyImport(source.plan, {
      manifest: source.manifest ? manifestToImportMap(source.manifest) : undefined,
      // Path and frontmatter go in with the create, so a note is filed the
      // moment it exists rather than by a follow-up patch that can not happen.
      createNote: async ({ body, path, frontmatter, attempt }) => {
        const meta = await untilCancelled(
          transport.notes.createNote({
            body,
            path,
            frontmatter,
            imported: true,
            // Where nothing covers it, a note takes the default level for new notes.
            stampDefault: true,
            attempt,
            signal: cancel.signal,
          }),
          cancel.signal,
        );
        return meta.note_id;
      },
      // Which links point at no note: read against the whole vault, so a link
      // to a note that was there before the import counts as resolved.
      listVault: () => untilCancelled(transport.notes.list(), cancel.signal),
      // A note whose path one already in the vault has is made under the next
      // free name.
      existingPaths: async () =>
        (await untilCancelled(transport.notes.list(), cancel.signal)).map((n) => n.path),
      onProgress: (progress) => {
        if (current === run) setActive((a) => a && { ...a, progress });
      },
      onWaiting: (waiting) => {
        if (current === run) setActive((a) => a && { ...a, waiting });
      },
      signal: stop.signal,
    });
    if (current !== run) return;
    const locked = cancel.signal.aborted;
    // A locked vault has no notes to list; unlocking lists them afresh.
    if (!locked) {
      refetchNotes();
      refreshBillingSummary();
    }
    setFinished({ result, hidden: source.hidden, locked, accountId });
  } finally {
    letGo();
    if (current === run) {
      current = null;
      stopping = null;
      cancelling = null;
      setActive(null);
    }
  }
}

/** `work`, or an `AbortError` as soon as `signal` aborts, whichever is first.
 *  The work is not undone: abandoned, a request may still land. */
function untilCancelled<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(aborted());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(aborted());
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

const aborted = () => new DOMException("The import stopped as the vault locked.", "AbortError");

/** Keep the screen on and ask before the page is left, until let go. */
function holdWhileRunning(): () => void {
  const awake = holdScreenAwake();
  const onLeave = (e: BeforeUnloadEvent) => {
    e.preventDefault();
    // Older browsers ask only when this is set.
    e.returnValue = true;
  };
  globalThis.addEventListener?.("beforeunload", onLeave);
  return () => {
    awake();
    globalThis.removeEventListener?.("beforeunload", onLeave);
  };
}

/** Back to nothing running and nothing kept. Tests only. */
export function resetImportRunForTest(): void {
  discardImport();
}
