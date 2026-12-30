/**
 * What moving or renaming one note does and why it can be refused, as the
 * explorer's moves, every write that changes a note's path and a move an agent
 * proposes ask it. The title of an open note checks for itself, to say why under
 * the field, and its write asks here. Pure: the callers write what it plans.
 */

import type { FolderSetting } from "@/lib/api/types";
import { type MoveEffect, PlanError, type PlanNote, planNoteMoveRules } from "@/lib/folders/plan";
import { mayRead, resolveAccess, rulesFrom } from "@/lib/folders/sharing";
import { noteAlreadyThere, takenPath } from "./links";
import { parentFolder } from "./paths";
import { pathError } from "./validate";

/** Said after a move or rename that left links behind (`linksLeft`). */
export const LINKS_LEFT = {
  message:
    "Some links in other notes were left with the old name or folder: a note could not be opened or changed, or the new link would show agents a private folder.",
  tone: "warning",
  durationMs: 12_000,
} as const;

/** The access rules a move leaves, and what it does to the note's level. */
export type NoteMovePlan = {
  readonly rules: ReadonlyArray<FolderSetting>;
  readonly effect: MoveEffect | null;
};

/** What stands where a note would move to: the live notes and the rules. */
export type MoveSurroundings = {
  readonly notes: ReadonlyArray<PlanNote>;
  readonly rules: ReadonlyArray<FolderSetting>;
};

/**
 * Plan moving `noteId` from one path to another (null: no folder and no path).
 * Throws a `PlanError` in the person's words for a path that is not one, a path
 * another live note has (compared ignoring case), and a path whose level belongs
 * to a folder of the same name. `had`: the note had this path before, and may have
 * it again whatever it holds.
 */
export function planNoteMove(
  { notes, rules }: MoveSurroundings,
  noteId: string,
  from: string | null,
  to: string | null,
  { had = false }: { readonly had?: boolean } = {},
): NoteMovePlan {
  const malformed = pathError(to, { allowC1: had });
  if (malformed) throw new PlanError("invalid", malformed);
  const taken = takenPath(notes, new Map([[noteId, to]]));
  if (taken !== null) throw new PlanError("conflict", noteAlreadyThere(taken));
  return planNoteMoveRules(rules, notes, noteId, from, to);
}

/**
 * Whether an agent may have a note put at `path`: in a folder agents can read,
 * and readable there itself. Never the top level, which no folder rule covers.
 * The bridge asks the same of the rules it holds (`propose_move`).
 */
export function agentsMayMoveTo(path: string, settings: ReadonlyArray<FolderSetting>): boolean {
  const folder = parentFolder(path);
  if (folder === null) return false;
  const rules = rulesFrom(settings);
  return mayRead(resolveAccess(folder, rules, "folder")) && mayRead(resolveAccess(path, rules));
}
