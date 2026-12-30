/**
 * Word-level inline diff: the changed words within a line and the one that
 * replaces it (see `lines.ts` and `marked.ts`). This diffs word, whitespace and
 * punctuation tokens, then coalesces runs of the same kind into segments a
 * renderer can wrap directly. The search under it also lines up whole lines.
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
 * preserved verbatim in the output. A combining mark stays with its letter:
 * alone, a changed accent would hang on a word that looks unchanged.
 */
function tokenize(text: string): ReadonlyArray<string> {
  if (text === "") return [];
  const normalised = text.replace(/\r\n?/g, "\n");
  return normalised.match(/\s+|[\p{L}\p{N}_][\p{L}\p{N}\p{M}_]*|[^\s\p{L}\p{N}_]+/gu) ?? [];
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
 * Entries found once on each side, in the same order on both (the longest run
 * of them): places the two sides must meet, for lists too different to search.
 */
function anchors(a: Int32Array, b: Int32Array): ReadonlyArray<readonly [number, number]> {
  const seen = (list: Int32Array) => {
    // Where an entry is, or -1 when it is there more than once.
    const at = new Map<number, number>();
    list.forEach((id, i) => {
      at.set(id, at.has(id) ? -1 : i);
    });
    return at;
  };
  const inB = seen(b);
  const pairs: Array<readonly [number, number]> = [];
  for (const [id, i] of seen(a)) {
    const j = inB.get(id) ?? -1;
    if (i >= 0 && j >= 0) pairs.push([i, j]);
  }
  pairs.sort((x, y) => x[0] - y[0]);

  // The longest run whose places in `b` rise too. `tails[n]` is the pair that
  // ends the best run of n + 1; `prev` leads back through it.
  const tails: number[] = [];
  const prev = new Int32Array(pairs.length);
  pairs.forEach(([, j], p) => {
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (pairs[tails[mid]!]![1] < j) lo = mid + 1;
      else hi = mid;
    }
    prev[p] = lo > 0 ? tails[lo - 1]! : -1;
    tails[lo] = p;
  });
  const out: Array<readonly [number, number]> = [];
  for (let p = tails.at(-1) ?? -1; p >= 0; p = prev[p]!) out.push(pairs[p]!);
  return out.reverse();
}

/** How many times a stretch between two anchors is itself cut at anchors. */
const MAX_DEPTH = 6;
/** The searches given up on in one diff, before the rest is not searched. */
const MAX_FAILED = 8;

/**
 * Compare two lists: one kind per entry of the result, in order, where an
 * "equal" or "removed" takes the next entry of `a` and an "equal" or "added"
 * the next of `b`. `capped` when the lists differ too much to work out edit by
 * edit. Their changed middle then comes out as one block replaced or, with
 * `anchored`, as blocks between the entries that are plainly the same.
 */
export function diffSequence(
  a: ReadonlyArray<string>,
  b: ReadonlyArray<string>,
  anchored = false,
): { readonly kinds: ReadonlyArray<DiffKind>; readonly capped: boolean } {
  // Interned, so the search compares numbers.
  const ids = new Map<string, number>();
  const intern = (list: ReadonlyArray<string>) =>
    Int32Array.from(list, (entry) => {
      let id = ids.get(entry);
      if (id === undefined) {
        id = ids.size;
        ids.set(entry, id);
      }
      return id;
    });
  const kinds: DiffKind[] = [];
  let failed = 0;
  const push = (kind: DiffKind, times: number) => {
    for (let i = 0; i < times; i++) kinds.push(kind);
  };

  const compare = (x: Int32Array, y: Int32Array, depth: number): void => {
    // The shared start and end need no search.
    let start = 0;
    while (start < x.length && start < y.length && x[start] === y[start]) start++;
    let endX = x.length;
    let endY = y.length;
    while (endX > start && endY > start && x[endX - 1] === y[endY - 1]) {
      endX--;
      endY--;
    }
    push("equal", start);
    const [midX, midY] = [x.subarray(start, endX), y.subarray(start, endY)];
    // With nothing left on one side there is nothing to line up.
    const search = midX.length > 0 && midY.length > 0;
    const script = search && failed < MAX_FAILED ? editScript(midX, midY, MAX_EDITS) : null;
    if (script) {
      for (const kind of script) kinds.push(kind);
    } else {
      if (search) failed++;
      const meet = search && anchored && depth < MAX_DEPTH ? anchors(midX, midY) : [];
      let [i, j] = [0, 0];
      for (const [atX, atY] of meet) {
        compare(midX.subarray(i, atX), midY.subarray(j, atY), depth + 1);
        kinds.push("equal");
        i = atX + 1;
        j = atY + 1;
      }
      if (meet.length > 0) compare(midX.subarray(i), midY.subarray(j), depth + 1);
      else {
        push("removed", midX.length);
        push("added", midY.length);
      }
    }
    push("equal", x.length - endX);
  };
  compare(intern(a), intern(b), 0);
  return { kinds, capped: failed > 0 };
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
