import { mixesDirections } from "@/lib/diff/hidden";
import { type DiffKind, diffSequence } from "@/lib/diff/inline";
import { type NoteLine, readLines, readsAnew, UNREAD } from "@/lib/diff/note-lines";

/**
 * Line diff of a note's text, for the review queue, the proposal cards and
 * History. Changes come with a few unchanged lines either side (a hunk) and
 * the unchanged lines between them are set apart, to show folded.
 */

/** One line. `before` and `after` are its line numbers on each side, from 1;
 *  `was` and `now` what it is as part of the note there. */
export type DiffRow = {
  readonly text: string;
  /** Said above it: what it and the lines after it are read as once saved,
   *  though their text did not change. */
  readonly notice?: string;
} & (
  | {
      readonly kind: "equal";
      readonly before: number;
      readonly after: number;
      readonly was: NoteLine;
      readonly now: NoteLine;
      /** Its text stays, but the note reads it as something else. */
      readonly turned?: boolean;
    }
  | {
      readonly kind: "removed";
      readonly before: number;
      readonly was: NoteLine;
      /** An empty line with no other line of its change beside it. */
      readonly alone?: boolean;
    }
  | {
      readonly kind: "added";
      readonly after: number;
      readonly now: NoteLine;
      readonly alone?: boolean;
    }
  /** A line that replaces one like it: `removed` is the line it was. */
  | {
      readonly kind: "edited";
      readonly removed: string;
      readonly before: number;
      readonly after: number;
      readonly was: NoteLine;
      readonly now: NoteLine;
    }
);

/** Whether a line is part of a change: in its text, or in how it is read. */
export const isChange = (row: DiffRow): boolean => row.kind !== "equal" || !!row.turned;

/** Whether a line may show its words out of saved order, on either side. */
export const rowMixes = (row: DiffRow): boolean =>
  mixesDirections(row.text) || (row.kind === "edited" && mixesDirections(row.removed));

export type DiffSection =
  /** Changed lines and their context; `number` counts the hunks from 1. */
  | { readonly kind: "hunk"; readonly number: number; readonly rows: ReadonlyArray<DiffRow> }
  /** Unchanged lines left out. */
  | { readonly kind: "fold"; readonly rows: ReadonlyArray<DiffRow> };

export type LineDiff = {
  /** In order; empty when nothing changed. */
  readonly sections: ReadonlyArray<DiffSection>;
  readonly hunks: number;
  /** Too much changed to compare all of it line by line and word by word:
   *  lines that only moved, or changed a little, may show as others. */
  readonly approximate: boolean;
  /** A side is too large to read as a note, so every line is its source, and
   *  none says that it is read differently. */
  readonly unread: boolean;
  /** Line endings changed, which no line shows: alone, or with lines that did. */
  readonly lineEndings: boolean;
};

/** Unchanged lines shown either side of a change. */
const CONTEXT = 3;

/**
 * The most text (both sides of every pair) compared word by word in one diff,
 * so that a long note rewritten line by line stays quick to open. The pairs
 * past it show as whole lines replaced.
 */
const MAX_WORD_CHARS = 100_000;

/** The most text read in one diff to match old lines with the new ones most
 *  like them: each pair weighed up reads both its lines. A change that needs
 *  more than is left has its lines matched by position. */
const MAX_WEIGHED_CHARS = 2_000_000;

/** How much of their words two lines share, at least, to show as one line
 *  edited. Under half, the marks would mix two sentences into neither. */
const ALIKE = 0.5;
/** The same, when the words they share are all at the two ends: one phrase
 *  changed in one place still reads as one line. */
const ALIKE_AT_ENDS = 0.3;

const LINE_END = /\r\n?|\n/;

/**
 * A text's lines. Any line ending counts (CRLF, a lone CR), so a note that
 * only changed its line endings has no changed lines. A line break at the end
 * makes an empty last line, as an editor shows it; no text is no lines.
 */
function splitLines(text: string): ReadonlyArray<string> {
  return text === "" ? [] : text.split(LINE_END);
}

/** A line's words, how often each is there, their length in all, and the line
 *  without its spaces. */
type Words = {
  readonly list: ReadonlyArray<string>;
  readonly bag: ReadonlyMap<string, number>;
  readonly size: number;
  readonly bare: string;
};

function wordsOf(line: string): Words {
  const list: ReadonlyArray<string> = line.match(/[\p{L}\p{N}_]+/gu) ?? [];
  const bag = new Map<string, number>();
  let size = 0;
  for (const word of list) {
    bag.set(word, (bag.get(word) ?? 0) + 1);
    size += word.length;
  }
  return { list, bag, size, bare: line.replace(/\s+/g, "") };
}

/** The length of the words two lines share at their start and their end. */
function sharedEnds(a: ReadonlyArray<string>, b: ReadonlyArray<string>): number {
  const most = Math.min(a.length, b.length);
  let size = 0;
  let start = 0;
  for (; start < most && a[start] === b[start]; start++) size += a[start]?.length ?? 0;
  for (let end = 1; end <= most - start && a.at(-end) === b.at(-end); end++) {
    size += a.at(-end)?.length ?? 0;
  }
  return size;
}

/** How alike two lines are, up to 1, or 0 for two different lines. Lines that
 *  differ only in spaces are one line, or they would be two that look equal. */
function likeness(a: Words, b: Words): number {
  const size = a.size + b.size;
  let shared = 0;
  for (const [word, times] of a.bag) shared += word.length * Math.min(times, b.bag.get(word) ?? 0);
  const like = size === 0 ? 0 : (2 * shared) / size;
  if (like >= ALIKE) return like;
  if (a.bare === b.bare) return 1;
  return size > 0 && (2 * sharedEnds(a.list, b.list)) / size >= ALIKE_AT_ENDS ? like : 0;
}

/** What is left of a diff's room to compare words (see `MAX_WORD_CHARS`) and
 *  to weigh up pairs (see `MAX_WEIGHED_CHARS`). */
type Room = { words: number; weighed: number; short: boolean };

const lengthOf = (lines: ReadonlyArray<string>) => lines.reduce((sum, l) => sum + l.length, 0);

/**
 * Which of a change's old lines each new line replaces, in order on both
 * sides: the pairs most alike, or by position when there are too many to
 * weigh up. A pair takes its text from the room for words, and one too long
 * for what is left is no pair.
 */
function pairLines(
  removed: ReadonlyArray<string>,
  added: ReadonlyArray<string>,
  room: Room,
): ReadonlyArray<readonly [number, number]> {
  const [n, m] = [removed.length, added.length];
  if (n === 0 || m === 0) return [];
  const pairs: Array<readonly [number, number]> = [];
  const sizeOf = (i: number, j: number) => (removed[i]?.length ?? 0) + (added[j]?.length ?? 0);
  // Every old line is read once for each new one, and the reverse.
  const cost = (m + 1) * lengthOf(removed) + (n + 1) * lengthOf(added) + n * m;
  const fits = (i: number, j: number) => {
    if (sizeOf(i, j) <= room.words) return true;
    room.short = true;
    return false;
  };
  if (cost > room.weighed) {
    room.short = true;
    for (let p = 0; p < Math.min(n, m); p++) {
      if (!fits(p, p)) continue;
      if (likeness(wordsOf(removed[p] ?? ""), wordsOf(added[p] ?? "")) === 0) continue;
      room.words -= sizeOf(p, p);
      pairs.push([p, p]);
    }
    return pairs;
  }
  room.weighed -= cost;
  const [a, b] = [removed.map(wordsOf), added.map(wordsOf)];
  // best[i][j]: the most likeness among the lines from i and j on.
  const width = m + 1;
  const scores = new Float64Array(n * m);
  const best = new Float64Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      const score = likeness(a[i] as Words, b[j] as Words);
      scores[i * m + j] = score;
      best[i * width + j] = Math.max(
        score > 0 ? score + (best[(i + 1) * width + j + 1] ?? 0) : 0,
        best[(i + 1) * width + j] ?? 0,
        best[i * width + j + 1] ?? 0,
      );
    }
  }
  for (let i = 0, j = 0; i < n && j < m; ) {
    const here = best[i * width + j] ?? 0;
    const score = scores[i * m + j] ?? 0;
    if (score > 0 && here === score + (best[(i + 1) * width + j + 1] ?? 0)) {
      if (fits(i, j)) {
        room.words -= sizeOf(i, j);
        pairs.push([i, j]);
      }
      i++;
      j++;
    } else if (here === (best[(i + 1) * width + j] ?? 0)) i++;
    else j++;
  }
  return pairs;
}

/** Whether a line that stayed ends differently, or a new one ends in a way
 *  the note's lines did not. */
function endingsChanged(before: string, after: string, rows: ReadonlyArray<DiffRow>): boolean {
  if (!before.includes("\r") && !after.includes("\r")) return false;
  const ends = (text: string) => text.match(/\r\n?|\n/g) ?? [];
  const [a, b] = [ends(before), ends(after)];
  const known = new Set(a.length > 0 ? a : ["\n"]);
  return rows.some((row) => {
    if (row.kind === "removed") return false;
    const now = b[row.after - 1];
    if (now === undefined) return false;
    const was = row.kind === "added" ? undefined : a[row.before - 1];
    return was === undefined ? !known.has(now) : was !== now;
  });
}

/** Changes too many to line up, line by line: a line the same in both at its
 *  place in a block replaced is unchanged. */
function alignByPosition(
  kinds: ReadonlyArray<DiffKind>,
  a: ReadonlyArray<string>,
  b: ReadonlyArray<string>,
): ReadonlyArray<DiffKind> {
  const out: DiffKind[] = [];
  let [i, j] = [0, 0];
  for (let k = 0; k < kinds.length; ) {
    let dels = 0;
    let adds = 0;
    for (; k < kinds.length && kinds[k] !== "equal"; k++) {
      if (kinds[k] === "removed") dels++;
      else adds++;
    }
    for (let p = 0; p < Math.max(dels, adds); p++) {
      if (p < dels && p < adds && a[i + p] === b[j + p]) {
        out.push("equal");
        continue;
      }
      if (p < dels) out.push("removed");
      if (p < adds) out.push("added");
    }
    i += dels;
    j += adds;
    for (; k < kinds.length && kinds[k] === "equal"; k++, i++, j++) out.push("equal");
  }
  return out;
}

/** "The 5 lines below become code." The same for one line has its own verb. */
const noticeOf = (size: number, what: string) =>
  size === 1
    ? `The line below ${what.replace(/^(?:become|stop)/, "$&s")}.`
    : `The ${size.toLocaleString("en")} lines below ${what}.`;

/**
 * The rows, with the lines that stay but are read as something else once saved
 * (a code block opened above them) made part of the change, and each run of
 * them told of on its first.
 */
function withNotices(rows: ReadonlyArray<DiffRow>): ReadonlyArray<DiffRow> {
  const out = [...rows];
  const anew = rows.map((row) =>
    row.kind === "equal" || row.kind === "edited"
      ? readsAnew(row.was, row.now, row.kind === "edited")
      : null,
  );
  for (let from = 0; from < rows.length; ) {
    const what = anew[from];
    if (!what) {
      from++;
      continue;
    }
    // An empty line is in no block, so it does not end a run.
    let to = from + 1;
    for (let next = to; next < rows.length; next++) {
      if (anew[next] === what) to = next + 1;
      else if (rows[next]?.kind !== "equal" || rows[next]?.text.trim() !== "") break;
    }
    const notice = noticeOf(to - from, what);
    for (let i = from; i < to; i++) {
      const row = rows[i] as DiffRow;
      out[i] = {
        ...row,
        ...(row.kind === "equal" ? { turned: true } : {}),
        ...(i === from ? { notice } : {}),
      };
    }
    from = to;
  }
  return out;
}

/** Hunks are the changed rows with their context, joined where the context of
 *  two meets or overlaps; the rest folds. A notice starts a hunk of its own,
 *  so that stepping through the changes stops at it. */
function toSections(rows: ReadonlyArray<DiffRow>): ReadonlyArray<DiffSection> {
  const sections: DiffSection[] = [];
  let hunks = 0;
  let done = 0;
  for (let r = rows.findIndex(isChange); r !== -1 && r < rows.length; ) {
    const from = Math.max(done, r - CONTEXT);
    // Past the last change that is within reach of the one before it.
    let last = r;
    let next = r + 1;
    let noticed = false;
    for (; next < rows.length && next - last <= 2 * CONTEXT + 1; next++) {
      const row = rows[next] as DiffRow;
      noticed = row.notice !== undefined;
      if (noticed) break;
      if (isChange(row)) last = next;
    }
    const to = noticed ? next : Math.min(rows.length, last + 1 + CONTEXT);
    if (from > done) sections.push({ kind: "fold", rows: rows.slice(done, from) });
    hunks++;
    sections.push({ kind: "hunk", number: hunks, rows: rows.slice(from, to) });
    done = to;
    r = to;
    while (r < rows.length && !isChange(rows[r] as DiffRow)) r++;
  }
  if (hunks > 0 && done < rows.length) sections.push({ kind: "fold", rows: rows.slice(done) });
  return sections;
}

export function diffLines(before: string, after: string): LineDiff {
  const a = splitLines(before);
  const b = splitLines(after);
  const compared = diffSequence(a, b, true);
  const kinds = compared.capped ? alignByPosition(compared.kinds, a, b) : compared.kinds;
  const read = [readLines(a), readLines(b)] as const;
  const unread = read[0] === null || read[1] === null;
  const was = (i: number) => (unread ? UNREAD : (read[0]?.[i] ?? UNREAD));
  const now = (j: number) => (unread ? UNREAD : (read[1]?.[j] ?? UNREAD));

  // Every line as a row. A run of changes pairs the lines it removes with the
  // ones like them that it adds; between two pairs, what it removes is first.
  const rows: DiffRow[] = [];
  const room: Room = { words: MAX_WORD_CHARS, weighed: MAX_WEIGHED_CHARS, short: false };
  let i = 0;
  let j = 0;
  const remove = (to: number) => {
    const alone = a.slice(i, to).every((line) => line === "");
    for (; i < to; i++) {
      rows.push({ kind: "removed", text: a[i]!, before: i + 1, was: was(i), alone });
    }
  };
  const add = (to: number) => {
    const alone = b.slice(j, to).every((line) => line === "");
    for (; j < to; j++) {
      rows.push({ kind: "added", text: b[j]!, after: j + 1, now: now(j), alone });
    }
  };
  for (let k = 0; k < kinds.length; ) {
    if (kinds[k] === "equal") {
      rows.push({
        kind: "equal",
        text: a[i]!,
        before: i + 1,
        after: j + 1,
        was: was(i),
        now: now(j),
      });
      i++;
      j++;
      k++;
      continue;
    }
    let endA = i;
    let endB = j;
    for (; k < kinds.length && kinds[k] !== "equal"; k++) {
      if (kinds[k] === "removed") endA++;
      else endB++;
    }
    const [fromA, fromB] = [i, j];
    for (const [p, q] of pairLines(a.slice(i, endA), b.slice(j, endB), room)) {
      const [atA, atB] = [fromA + p, fromB + q];
      const [removed, text] = [a[atA]!, b[atB]!];
      remove(atA);
      add(atB);
      rows.push({
        kind: "edited",
        removed,
        text,
        before: atA + 1,
        after: atB + 1,
        was: was(atA),
        now: now(atB),
      });
      i++;
      j++;
    }
    remove(endA);
    add(endB);
  }

  const sections = toSections(withNotices(rows));
  const hunks = sections.filter((section) => section.kind === "hunk").length;

  return {
    sections,
    hunks,
    approximate: compared.capped || room.short,
    unread,
    lineEndings: endingsChanged(before, after, rows),
  };
}

/** Said of a diff that is `unread`. */
export const UNREAD_NOTICE =
  "Too much to show as it would look, so this is its source. Look out for code fences and comments: they change how the text below them reads, and that is not pointed out here.";

/** One place a text changed: the lines it had there, and the lines it has. An
 *  edited line is on both sides, and one only read differently on the new. */
export type ChangedBlock = {
  readonly removed: ReadonlyArray<DiffRow>;
  readonly added: ReadonlyArray<DiffRow>;
};

/**
 * The places `after` changes `before`, each as its two sides apart: the lines
 * there now, then the lines that would replace them. For a card that says
 * whose words are whose. What it says of a whole diff is on the first line.
 */
export function changedBlocks(before: string, after: string): ReadonlyArray<ChangedBlock> {
  const blocks: ChangedBlock[] = [];
  let rows: DiffRow[] = [];
  const close = () => {
    if (rows.length > 0) {
      blocks.push({
        removed: rows.filter((row) => row.kind !== "added" && row.kind !== "equal"),
        added: rows.filter((row) => row.kind !== "removed"),
      });
    }
    rows = [];
  };
  const { sections, unread } = diffLines(before, after);
  for (const section of sections) {
    if (section.kind === "fold") continue;
    for (const row of section.rows) {
      if (!isChange(row) || row.notice) close();
      if (isChange(row)) rows.push(row);
    }
    close();
  }
  const [first] = blocks;
  if (unread && first) {
    const noted = ([row, ...rest]: ReadonlyArray<DiffRow>) =>
      row ? [{ ...row, notice: UNREAD_NOTICE }, ...rest] : [];
    blocks[0] =
      first.added.length > 0
        ? { ...first, added: noted(first.added) }
        : { ...first, removed: noted(first.removed) };
  }
  return blocks;
}
