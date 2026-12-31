/**
 * The notes an agent filed at the path of one of the person's private notes
 * (`SamePath`), for the person to rename or remove either. The agent is not told.
 */

import type { NoteMetadata } from "@/lib/api/types";
import { pushInto } from "@/lib/collections";

export type SharedPath = {
  readonly agents: NoteMetadata;
  /** The private notes at that path: one, or more until each has its own name. */
  readonly mine: ReadonlyArray<NoteMetadata>;
};

export function sharedWithPrivate(notes: ReadonlyArray<NoteMetadata>): ReadonlyArray<SharedPath> {
  const mine = new Map<string, NoteMetadata[]>();
  for (const n of notes) {
    if (n.same_path === "private" && n.path !== null) pushInto(mine, n.path.toLowerCase(), n);
  }
  if (mine.size === 0) return [];
  return notes.flatMap((n) => {
    const beside = n.same_path === "agents" ? mine.get(n.path?.toLowerCase() ?? "") : undefined;
    return beside ? [{ agents: n, mine: beside }] : [];
  });
}
