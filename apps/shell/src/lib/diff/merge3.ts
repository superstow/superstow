import { diffSequence } from "@/lib/diff/inline";

/**
 * Three-way merge for a proposal written against an older version of its
 * note. `base` is the text the agent read, `ours` the note as it is now, and
 * `theirs` what the agent proposed. Lines only one side changed take that
 * side's change. Where both changed the same lines, both versions are kept,
 * one after the other between marker lines, so nothing either side wrote is
 * lost and the person picks what stays.
 *
 * The markers are plain paragraphs of their own, set apart by blank lines, so
 * the review editor never reads one as a heading or a rule. They carry no
 * formatting: text typed over one would take it on. The editor marks them by
 * their words instead (`isMarkerLine`).
 */

export const CLASH_START = "Both changed this part. The note now:";
export const CLASH_AGENT = "The agent's version:";
export const CLASH_END = "End of both versions.";
/** Opens the agent's text when the version it read could not be opened. */
export const ALONGSIDE_START =
  "The agent's version, written against an earlier version of this note:";

/** The marker text alone, as it reads once the editor has written it out:
 *  without any escaping, or the bold an older build's markers had. */
const bare = (line: string) => line.replace(/[*\\]/g, "").trim();
/** Every marker line: any one left in the text would land in the note. */
const MARKERS = new Set([CLASH_START, CLASH_AGENT, CLASH_END, ALONGSIDE_START].map(bare));

/** Whether `line` is a marker line, and not text either side wrote. */
export function isMarkerLine(line: string): boolean {
  return MARKERS.has(bare(line));
}

/** Lines that open a marked part. */
const OPENERS = new Set([CLASH_START, ALONGSIDE_START].map(bare));

/** How many marked parts `text` still opens: what the review's notice counts. */
export function markedParts(text: string): number {
  if (![...OPENERS].some((opener) => text.includes(opener))) return 0;
  return splitLines(text).filter((line) => OPENERS.has(bare(line))).length;
}

/** Whether `text` still holds a marked part the person has not settled. */
export function hasUnsettledMarks(text: string): boolean {
  // Checked on every keystroke: most text holds none, so skip the split.
  for (const marker of MARKERS) {
    if (text.includes(marker)) return splitLines(text).some(isMarkerLine);
  }
  return false;
}

export type Merged = {
  readonly text: string;
  /** How many parts are marked for the person to settle. */
  readonly clashes: number;
};

const splitLines = (text: string): string[] => (text === "" ? [] : text.split("\n"));

/** One side's change to the base: base lines `s` to `e` (exclusive) become
 *  `lines`. An insertion has `s === e`. */
type Hunk = { readonly s: number; e: number; readonly lines: string[]; readonly ours: boolean };

function hunks(base: ReadonlyArray<string>, side: ReadonlyArray<string>, ours: boolean): Hunk[] {
  const out: Hunk[] = [];
  let cur: Hunk | null = null;
  let i = 0;
  let j = 0;
  for (const kind of diffSequence(base, side).kinds) {
    if (kind === "equal") {
      if (cur) out.push(cur);
      cur = null;
      i++;
      j++;
      continue;
    }
    cur ??= { s: i, e: i, lines: [], ours };
    if (kind === "removed") cur.e = ++i;
    else cur.lines.push(side[j++]!);
  }
  if (cur) out.push(cur);
  return out;
}

/** Base lines `from` to `to` with `changes` (in order, inside the range) applied. */
function apply(
  base: ReadonlyArray<string>,
  from: number,
  to: number,
  changes: ReadonlyArray<Hunk>,
): string[] {
  const out: string[] = [];
  let i = from;
  for (const h of changes) {
    while (i < h.s) out.push(base[i++]!);
    out.push(...h.lines);
    i = h.e;
  }
  while (i < to) out.push(base[i++]!);
  return out;
}

const same = (x: ReadonlyArray<string>, y: ReadonlyArray<string>) =>
  x.length === y.length && x.every((line, k) => line === y[k]);

/** Lines written out with blank lines kept around each marked part. */
function writer() {
  const out: string[] = [];
  let blankNext = false;
  const line = (text: string) => {
    if (blankNext && text !== "") out.push("");
    blankNext = false;
    out.push(text);
  };
  /** A block of its own: a blank line before and after it. */
  const block = (lines: ReadonlyArray<string>) => {
    if (out.length > 0 && out[out.length - 1] !== "") out.push("");
    for (const l of lines) out.push(l);
    blankNext = true;
  };
  return { out, line, block };
}

/** The current text first, then the agent's, marked: there is no base to merge on. */
function alongside(ours: string, theirs: string): Merged {
  const w = writer();
  for (const l of splitLines(ours)) w.line(l);
  w.block([ALONGSIDE_START, "", ...splitLines(theirs), "", CLASH_END]);
  return { text: w.out.join("\n"), clashes: 1 };
}

/**
 * Merge `theirs` onto `ours`, both changed from `base`. A null `base` (the
 * version the agent read could not be opened) keeps `ours` whole and puts
 * `theirs` after it, marked.
 */
export function merge3(base: string | null, ours: string, theirs: string): Merged {
  if (ours === theirs) return { text: ours, clashes: 0 };
  if (base === null) return alongside(ours, theirs);
  if (base === ours) return { text: theirs, clashes: 0 };
  if (base === theirs) return { text: ours, clashes: 0 };

  const o = splitLines(base);
  // Both sides' changes in base order; at one place an insertion goes first.
  const changes = [
    ...hunks(o, splitLines(ours), true),
    ...hunks(o, splitLines(theirs), false),
  ].sort((x, y) => x.s - y.s || x.e - y.e);

  const w = writer();
  let clashes = 0;
  let i = 0;
  for (let k = 0; k < changes.length; ) {
    // A run of changes that touch the same base lines, or insert at one place.
    const run = [changes[k++]!];
    const from = run[0]!.s;
    let to = run[0]!.e;
    while (k < changes.length) {
      const h = changes[k]!;
      const overlaps = (h.s < to && from < h.e) || (h.s === h.e && from === to && h.s === from);
      if (!overlaps) break;
      run.push(h);
      to = Math.max(to, h.e);
      k++;
    }
    while (i < from) w.line(o[i++]!);
    const now = apply(
      o,
      from,
      to,
      run.filter((h) => h.ours),
    );
    const agent = apply(
      o,
      from,
      to,
      run.filter((h) => !h.ours),
    );
    if (run.every((h) => h.ours) || same(now, agent)) for (const l of now) w.line(l);
    else if (run.every((h) => !h.ours)) for (const l of agent) w.line(l);
    else {
      clashes++;
      w.block([CLASH_START, "", ...now, "", CLASH_AGENT, "", ...agent, "", CLASH_END]);
    }
    i = to;
  }
  while (i < o.length) w.line(o[i++]!);
  return { text: w.out.join("\n"), clashes };
}
