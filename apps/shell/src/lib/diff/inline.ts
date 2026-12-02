/**
 * Word-level inline diff: the proposal preview beside a note, and the changed
 * words within a pair of lines in the review editor's Changes view (see
 * `lines.ts`). This diffs word, whitespace and punctuation tokens, then
 * coalesces runs of the same kind into segments a renderer can wrap directly.
 *
 * Runs on every save while a proposal is open, so it has to stay cheap on a
 * long note: the shared start and end are trimmed first, then the middle goes
 * through Myers' diff, which costs O((n+m)·D) for D edits rather than the
 * O(n·m) of a full table. A proposal usually touches a small part of a note,
 * so D is small.
 */

export type InlineSegment = {
  readonly kind: "equal" | "added" | "removed";
  readonly text: string;
};

/**
 * Tokenise into runs of word characters, whitespace, and punctuation so the
 * diff aligns on word boundaries and whitespace (including newlines) is
 * preserved verbatim in the output.
 */
function tokenize(text: string): ReadonlyArray<string> {
  if (text === "") return [];
  const normalised = text.replace(/\r\n?/g, "\n");
  return normalised.match(/\s+|[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]+/gu) ?? [];
}

/**
 * The most edits worked out token by token (or line by line). Myers keeps one
 * row of positions per edit, (D+1)² numbers in all, so this bounds the memory
 * to a few MB. Above it, the changed middle shows as one block replaced (no
 * finer marks): the editor stays the source of truth for accept, the marks
 * are advisory.
 */
const MAX_EDITS = 1500;

export type DiffKind = InlineSegment["kind"];

/**
 * Myers' shortest edit script over interned tokens, as kinds in order, or
 * null when it needs more than `maxEdits` edits. A replacement comes out as
 * removed then added: at each step the search prefers a deletion.
 */
function editScript(a: Int32Array, b: Int32Array, maxEdits: number): DiffKind[] | null {
  const n = a.length;
  const m = b.length;
  const max = n + m;
  const offset = max + 1;
  const v = new Int32Array(2 * max + 3);
  // trace[d] holds v for diagonals -d..d before step d.
  const trace: Int32Array[] = [];
  let found = -1;
  for (let d = 0; d <= Math.min(max, maxEdits) && found < 0; d++) {
    trace.push(v.slice(offset - d, offset + d + 1));
    for (let k = -d; k <= d; k += 2) {
      let x =
        k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!)
          ? v[offset + k + 1]!
          : v[offset + k - 1]! + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) {
        found = d;
        break;
      }
    }
  }
  if (found < 0) return null;

  // Walk back from the end; the kinds come out last first.
  const rev: DiffKind[] = [];
  let x = n;
  let y = m;
  for (let d = found; d >= 0; d--) {
    const row = trace[d]!;
    const at = (k: number) => row[k + d]!;
    const k = x - y;
    const prevK = k === -d || (k !== d && at(k - 1) < at(k + 1)) ? k + 1 : k - 1;
    const prevX = d === 0 ? 0 : at(prevK);
    const prevY = d === 0 ? 0 : prevX - prevK;
    while (x > prevX && y > prevY) {
      rev.push("equal");
      x--;
      y--;
    }
    if (d === 0) break;
    rev.push(x === prevX ? "added" : "removed");
    x = prevX;
    y = prevY;
  }
  return rev.reverse();
}

/**
 * Compare two lists: one kind per entry of the result, in order, where an
 * "equal" or "removed" takes the next entry of `a` and an "equal" or "added"
 * the next of `b`. `capped` when the lists differ too much to work out edit by
 * edit, so their changed middle came out as one block replaced.
 */
export function diffSequence(
  a: ReadonlyArray<string>,
  b: ReadonlyArray<string>,
): { readonly kinds: ReadonlyArray<DiffKind>; readonly capped: boolean } {
  // The shared start and end need no search.
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }

  // Intern the middle's entries so the search compares numbers.
  const ids = new Map<string, number>();
  const intern = (list: ReadonlyArray<string>, from: number, to: number) => {
    const out = new Int32Array(to - from);
    for (let i = from; i < to; i++) {
      let id = ids.get(list[i]!);
      if (id === undefined) {
        id = ids.size;
        ids.set(list[i]!, id);
      }
      out[i - from] = id;
    }
    return out;
  };
  // With nothing left on one side there is nothing to line up.
  const search = endA > start && endB > start;
  const script = search
    ? editScript(intern(a, start, endA), intern(b, start, endB), MAX_EDITS)
    : null;

  const kinds: DiffKind[] = [];
  for (let i = 0; i < start; i++) kinds.push("equal");
  if (script) {
    for (const kind of script) kinds.push(kind);
  } else {
    for (let i = start; i < endA; i++) kinds.push("removed");
    for (let j = start; j < endB; j++) kinds.push("added");
  }
  for (let i = endA; i < a.length; i++) kinds.push("equal");
  return { kinds, capped: search && script === null };
}

export function diffInline(before: string, after: string): ReadonlyArray<InlineSegment> {
  const a = tokenize(before);
  const b = tokenize(after);
  const { kinds } = diffSequence(a, b);

  // Coalesce adjacent same-kind runs into single segments.
  const segments: InlineSegment[] = [];
  let i = 0;
  let j = 0;
  for (let k = 0; k < kinds.length; ) {
    const kind = kinds[k]!;
    let end = k + 1;
    while (end < kinds.length && kinds[end] === kind) end++;
    const length = end - k;
    const tokens = kind === "added" ? b.slice(j, j + length) : a.slice(i, i + length);
    segments.push({ kind, text: tokens.join("") });
    if (kind !== "added") i += length;
    if (kind !== "removed") j += length;
    k = end;
  }
  return segments;
}
