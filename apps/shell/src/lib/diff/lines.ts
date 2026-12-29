import { type DiffKind, diffInline, diffSequence, type InlineSegment } from "@/lib/diff/inline";

/**
 * Line diff for the review editor's Changes view: a note's markdown source as
 * a unified diff. Changes come with a few unchanged lines either side (a
 * hunk) and the unchanged lines between them are set apart, to show folded.
 */

/** One line. `before` and `after` are its line numbers on each side, from 1.
 *  `words` marks what changed within a line that replaces another. */
export type DiffRow =
  | {
      readonly kind: "equal";
      readonly text: string;
      readonly before: number;
      readonly after: number;
    }
  | {
      readonly kind: "removed";
      readonly text: string;
      readonly before: number;
      readonly words?: ReadonlyArray<InlineSegment>;
    }
  | {
      readonly kind: "added";
      readonly text: string;
      readonly after: number;
      readonly words?: ReadonlyArray<InlineSegment>;
    };

export type DiffSection =
  /** Changed lines and their context; `number` counts the hunks from 1. */
  | { readonly kind: "hunk"; readonly number: number; readonly rows: ReadonlyArray<DiffRow> }
  /** Unchanged lines left out. */
  | { readonly kind: "fold"; readonly rows: ReadonlyArray<DiffRow> };

export type LineDiff = {
  /** In order; empty when nothing changed. */
  readonly sections: ReadonlyArray<DiffSection>;
  readonly added: number;
  readonly removed: number;
  readonly hunks: number;
  /** Too much changed to line the two sides up exactly: lines that only moved
   *  may be among the changed ones. */
  readonly approximate: boolean;
  /** No line changed, but the line endings did. */
  readonly onlyLineEndings: boolean;
};

/** Unchanged lines shown either side of a change. */
const CONTEXT = 3;

/**
 * The most text (both sides of every pair) compared word by word in one diff,
 * so that a long note rewritten line by line stays quick to open. The pairs
 * past it show as whole lines replaced.
 */
const MAX_WORD_CHARS = 100_000;

/**
 * A text's lines. Any line ending counts (CRLF, a lone CR), so a note that
 * only changed its line endings has no changed lines. A line break at the end
 * makes an empty last line, as an editor shows it; no text is no lines.
 */
function splitLines(text: string): ReadonlyArray<string> {
  return text === "" ? [] : text.split(/\r\n?|\n/);
}

/** What changed between a removed line and the line that replaces it, or null
 *  when they share no word and the marks would cover both whole. A pair that
 *  differs only in spaces is always marked, or the two would look the same. */
function pairWords(removed: string, added: string): ReadonlyArray<InlineSegment> | null {
  const segments = diffInline(removed, added);
  const bare = (text: string) => text.replace(/\s+/g, "");
  return bare(removed) === bare(added) ||
    segments.some((s) => s.kind === "equal" && /[\p{L}\p{N}]/u.test(s.text))
    ? segments
    : null;
}

/** A block replaced, line by line: a line the same in both at its place in the
 *  block is unchanged. */
function alignByPosition(
  kinds: ReadonlyArray<DiffKind>,
  a: ReadonlyArray<string>,
  b: ReadonlyArray<string>,
): ReadonlyArray<DiffKind> {
  const start = kinds.findIndex((kind) => kind !== "equal");
  let dels = 0;
  let adds = 0;
  for (const kind of kinds) {
    if (kind === "removed") dels++;
    else if (kind === "added") adds++;
  }
  const out = kinds.slice(0, start);
  for (let p = 0; p < Math.max(dels, adds); p++) {
    if (p < dels && p < adds && a[start + p] === b[start + p]) {
      out.push("equal");
      continue;
    }
    if (p < dels) out.push("removed");
    if (p < adds) out.push("added");
  }
  for (let k = start + dels + adds; k < kinds.length; k++) out.push("equal");
  return out;
}

export function diffLines(before: string, after: string): LineDiff {
  const a = splitLines(before);
  const b = splitLines(after);
  const compared = diffSequence(a, b);
  const kinds = compared.capped ? alignByPosition(compared.kinds, a, b) : compared.kinds;

  // Every line as a row. A run of changes lists what it removes, then what it
  // adds, and pairs the two by position.
  const rows: DiffRow[] = [];
  let wordRoom = MAX_WORD_CHARS;
  let i = 0;
  let j = 0;
  for (let k = 0; k < kinds.length; ) {
    if (kinds[k] === "equal") {
      rows.push({ kind: "equal", text: a[i]!, before: i + 1, after: j + 1 });
      i++;
      j++;
      k++;
      continue;
    }
    let dels = 0;
    let adds = 0;
    for (; k < kinds.length && kinds[k] !== "equal"; k++) {
      if (kinds[k] === "removed") dels++;
      else adds++;
    }
    const words: Array<ReadonlyArray<InlineSegment> | null> = [];
    for (let p = 0; p < Math.min(dels, adds); p++) {
      const [from, to] = [a[i + p]!, b[j + p]!];
      const size = from.length + to.length;
      const fits = size <= wordRoom;
      if (fits) wordRoom -= size;
      words.push(fits ? pairWords(from, to) : null);
    }
    for (let p = 0; p < dels; p++) {
      const marks = words[p]?.filter((s) => s.kind !== "added");
      rows.push({
        kind: "removed",
        text: a[i]!,
        before: i + 1,
        ...(marks ? { words: marks } : {}),
      });
      i++;
    }
    for (let p = 0; p < adds; p++) {
      const marks = words[p]?.filter((s) => s.kind !== "removed");
      rows.push({ kind: "added", text: b[j]!, after: j + 1, ...(marks ? { words: marks } : {}) });
      j++;
    }
  }

  // Hunks are the changed rows with their context, joined where the context
  // of two meets or overlaps; the rest folds.
  const sections: DiffSection[] = [];
  let hunks = 0;
  let done = 0;
  for (let r = rows.findIndex((row) => row.kind !== "equal"); r !== -1 && r < rows.length; ) {
    const from = Math.max(done, r - CONTEXT);
    // Past the last change that is within reach of the one before it.
    let last = r;
    let next = r + 1;
    for (; next < rows.length && next - last <= 2 * CONTEXT + 1; next++) {
      if (rows[next]!.kind !== "equal") last = next;
    }
    const to = Math.min(rows.length, last + 1 + CONTEXT);
    if (from > done) sections.push({ kind: "fold", rows: rows.slice(done, from) });
    hunks++;
    sections.push({ kind: "hunk", number: hunks, rows: rows.slice(from, to) });
    done = to;
    r = to;
    while (r < rows.length && rows[r]!.kind === "equal") r++;
  }
  if (hunks > 0 && done < rows.length) sections.push({ kind: "fold", rows: rows.slice(done) });

  return {
    sections,
    added: rows.reduce((sum, row) => sum + (row.kind === "added" ? 1 : 0), 0),
    removed: rows.reduce((sum, row) => sum + (row.kind === "removed" ? 1 : 0), 0),
    hunks,
    approximate: compared.capped,
    onlyLineEndings: hunks === 0 && before !== after,
  };
}

/** One place a text changed: the lines it had there, and the lines it has. */
export type ChangedBlock = {
  readonly removed: ReadonlyArray<Extract<DiffRow, { kind: "removed" }>>;
  readonly added: ReadonlyArray<Extract<DiffRow, { kind: "added" }>>;
};

/**
 * The places `after` changes `before`, each as its two sides apart: the lines
 * there now, then the lines that would replace them, with the changed words
 * marked within each. For a preview that reads as sentences, where a word
 * diff run together mixes two people's words into one line.
 */
export function changedBlocks(before: string, after: string): ReadonlyArray<ChangedBlock> {
  const blocks: ChangedBlock[] = [];
  let removed: Array<Extract<DiffRow, { kind: "removed" }>> = [];
  let added: Array<Extract<DiffRow, { kind: "added" }>> = [];
  const close = () => {
    if (removed.length > 0 || added.length > 0) blocks.push({ removed, added });
    removed = [];
    added = [];
  };
  for (const section of diffLines(before, after).sections) {
    if (section.kind === "fold") continue;
    for (const row of section.rows) {
      if (row.kind === "removed") removed.push(row);
      else if (row.kind === "added") added.push(row);
      else close();
    }
    close();
  }
  return blocks;
}
