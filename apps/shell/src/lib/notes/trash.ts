import { isUnderPath } from "./paths";
import type { TrashItem } from "./tree";

/**
 * The bin rows that deleting `item` for good takes: a note row alone, or a
 * folder row with every row at or under its path (the folders beneath it and
 * the trashed notes in it, the same rule the transport's folder purge uses).
 */
export function rowsGoingWith(
  bin: ReadonlyArray<TrashItem>,
  item: TrashItem,
): ReadonlyArray<TrashItem> {
  if (item.kind === "note") return [item];
  return bin.filter((t) => isUnderPath(t.path, item.path));
}

/** One write of a permanent delete, and how many bin rows it takes. */
export type PurgeStep =
  | { readonly kind: "note"; readonly noteId: string; readonly count: 1 }
  | {
      readonly kind: "folder";
      readonly path: string;
      /** The trashed notes that go with it. */
      readonly notes: ReadonlyArray<string>;
      readonly count: number;
    };

/**
 * Delete `rows` for good in the fewest writes: each outermost folder takes the
 * rows under it in one write (a folder beneath it is purged by it, so it is
 * never asked for again), and each note left over goes on its own.
 */
export function purgeSteps(rows: ReadonlyArray<TrashItem>): ReadonlyArray<PurgeStep> {
  const folders = rows.filter((t) => t.kind === "folder");
  const outer = folders.filter(
    (f) => !folders.some((o) => o.path !== f.path && isUnderPath(f.path, o.path)),
  );
  const covered = new Set<TrashItem>();
  const steps: PurgeStep[] = outer.map((f) => {
    const under = rows.filter((t) => isUnderPath(t.path, f.path));
    for (const t of under) covered.add(t);
    return {
      kind: "folder",
      path: f.path,
      notes: under.flatMap((t) => (t.kind === "note" ? [t.note_id] : [])),
      count: under.length,
    };
  });
  for (const t of rows) {
    if (t.kind === "note" && !covered.has(t))
      steps.push({ kind: "note", noteId: t.note_id, count: 1 });
  }
  return steps;
}
