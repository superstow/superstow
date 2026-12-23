import type { LeftNote } from "@/lib/transport";

/** How long an accept or discard can be undone: the server refuses an undo
 *  after this. */
export const UNDO_TIMEOUT_MS = 10_000;

/** What the person is told when a discard leaves a note an earlier accept made. */
export function leftNoteMessage(left: LeftNote): string {
  const at = left.path ? `, at ${left.path}` : "";
  return `The note an earlier accept of this proposal made is still in your notes${at}. Delete it if you do not want it.`;
}

/** What the person is told when an undone accept leaves the note it made,
 *  because the note changed after the accept. */
export function keptAfterUndoMessage(left: LeftNote): string {
  const at = left.path ? `, at ${left.path}` : "";
  return `Undone. The note this accept made changed after it, so it stays in your notes${at}. Delete it if you do not want it.`;
}

/** A notice the review editor hands the queue it leaves for. */
export type Carried =
  /** A note a discard left behind: shown until closed. */
  | { readonly kind: "left"; readonly message: string }
  /** An accept or discard, with Undo while the server still takes one. */
  | {
      readonly kind: "resolved";
      readonly message: string;
      readonly proposalId: string;
      /** Epoch ms after which Undo is no longer offered. */
      readonly undoUntil: number;
      /** Why it cannot be undone, if so: shown in place of Undo. */
      readonly cannotUndo?: string;
      /** The shared key a bridge sealed it under, if one did: a move of the
       *  key past it takes the Undo away. */
      readonly sealKey?: number;
    };

// The review editor leaves for the queue once an accept or discard lands, so
// what it has to say is shown there.
let carried: Carried[] = [];

/** Hand a notice to the queue the review editor is leaving for. */
export function carryToQueue(notice: Carried): void {
  carried.push(notice);
}

/** The notices the review editor left, once. */
export function takeCarried(): ReadonlyArray<Carried> {
  const taken = carried;
  carried = [];
  return taken;
}

/** Drop what the editor left, unshown: the session ended. */
export function forgetCarried(): void {
  carried = [];
}
