/**
 * A note's history as the History panel shows it: versions grouped into the
 * editing sessions the server's history rule keeps one of each.
 */

import type { NoteVersion } from "@/lib/transport";

/**
 * `versions` (newest first) in editing sessions, newest first: each run of
 * versions less than `gapMs` apart, as the history rule groups them. A
 * session's first entry is its last save, the one kept once it is old.
 */
export function editingSessions(
  versions: ReadonlyArray<NoteVersion>,
  gapMs: number,
): ReadonlyArray<ReadonlyArray<NoteVersion>> {
  const sessions: NoteVersion[][] = [];
  let newer: number | null = null;
  for (const version of versions) {
    const time = Date.parse(version.createdAt);
    const last = sessions.at(-1);
    if (last && newer !== null && newer - time < gapMs) last.push(version);
    else sessions.push([version]);
    newer = time;
  }
  return sessions;
}

/**
 * A fresh first page of a note's history (`fresh`, with its `freshNext`) on
 * top of the versions read so far (`had`, with `hadNext`), so the pages
 * already read below it are kept rather than read again. When the fresh page
 * holds every version, it stands alone: what is missing from it is gone.
 * Times compare as text, the order the server lists them in.
 */
export function withNewest(
  fresh: ReadonlyArray<NoteVersion>,
  freshNext: string | null,
  had: ReadonlyArray<NoteVersion>,
  hadNext: string | null,
): { readonly versions: ReadonlyArray<NoteVersion>; readonly next: string | null } {
  const oldest = fresh.at(-1);
  if (!oldest || freshNext === null) return { versions: fresh, next: freshNext };
  const listed = new Set(fresh.map((v) => v.snapshotId));
  const below = had.filter((v) => v.createdAt < oldest.createdAt && !listed.has(v.snapshotId));
  return below.length > 0
    ? { versions: [...fresh, ...below], next: hadNext }
    : { versions: fresh, next: freshNext };
}

/** When a version was stored, in words: "Today, 14:05", "Yesterday, 09:12",
 *  "28 Nov, 14:05", and the year once it is not this one. Local time. */
export function versionTime(iso: string, now: Date = new Date()): string {
  const at = new Date(iso);
  const time = at.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (at.toDateString() === now.toDateString()) return `Today, ${time}`;
  if (at.toDateString() === yesterday.toDateString()) return `Yesterday, ${time}`;
  const date = at.toLocaleDateString(undefined, {
    day: "numeric",
    month: "short",
    ...(at.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }),
  });
  return `${date}, ${time}`;
}

/** Run at most `n` of the tasks handed to it at once; the rest wait their
 *  turn, first come first served. */
export function limitConcurrency(n: number) {
  let running = 0;
  const waiting: Array<() => void> = [];
  return function limited<T>(task: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const run = () => {
        running++;
        task()
          .then(resolve, reject)
          .finally(() => {
            running--;
            waiting.shift()?.();
          });
      };
      if (running < n) run();
      else waiting.push(run);
    });
  };
}
