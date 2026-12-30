import { diffInline, type InlineSegment } from "@/lib/diff/inline";
import type { DiffRow } from "@/lib/diff/lines";
import {
  type Construct,
  type NoteLine,
  type PrefixPart,
  type Range,
  readInline,
  readPrefix,
} from "@/lib/diff/note-lines";

/**
 * One line of a diff as the note looks, with what changed marked in it: a
 * list of pieces whose texts, put together, are both sides of the line to the
 * character. A piece's symbols are `drawn` (a bullet, bold, a link's look)
 * only while the look says all there is to know. Where the symbols are what
 * changed, they are pieces of text like any other.
 */
export type Piece = {
  readonly kind: InlineSegment["kind"];
  readonly text: string;
  /** Shown as a look and not as text: which symbol it is. */
  readonly drawn?: Exclude<PrefixPart["kind"], "spaces" | "number"> | "mark" | "fence" | "rule";
  /** The part of an indent that is not drawn. */
  readonly spaces?: boolean;
  /** Leading symbols that are what changed, so they show as symbols. */
  readonly symbols?: boolean;
  /** A list item's number, which hangs as a bullet does. */
  readonly number?: boolean;
  readonly strong?: boolean;
  readonly em?: boolean;
  readonly code?: boolean;
  readonly link?: boolean;
  /** A link's address, beside its words. */
  readonly target?: boolean;
  /** The address of a link in an unchanged line, or its note where the words
   *  are others: told on hover, and beside the link once the line changes. */
  readonly href?: string;
};

export type MarkedLine = {
  readonly pieces: ReadonlyArray<Piece>;
  readonly mode: NoteLine["mode"];
  /** 1 to 3, or 0 for a line that is no heading. */
  readonly heading: number;
  /** The same for the line it was, where that differs. */
  readonly wasHeading?: number;
  /** How many quotes deep. */
  readonly quotes: number;
  /** Spaces it is indented by, as part of a list. */
  readonly indent: number;
  /** It starts with a drawn bullet, number or box. */
  readonly item: boolean;
};

const WORDS = /[\p{L}\p{N}]/u;

/**
 * The changed words between two lines, without the islands: a comma or a
 * space that happens to be on both sides of a rewritten phrase joins the
 * phrase, so it reads as one phrase for another.
 */
function changedWords(before: string, after: string): ReadonlyArray<InlineSegment> {
  // Each change as what it takes out and puts in, with the same text between.
  const same: string[] = [""];
  const changes: Array<{ removed: string; added: string }> = [];
  let open = false;
  for (const { kind, text } of diffInline(before, after)) {
    if (kind === "equal") {
      if (open) same.push(text);
      else same[same.length - 1] += text;
      open = false;
      continue;
    }
    if (!open) changes.push({ removed: "", added: "" });
    open = true;
    const change = changes.at(-1);
    if (change) change[kind] += text;
  }
  if (open) same.push("");

  const out: InlineSegment[] = [];
  const push = (kind: InlineSegment["kind"], text: string) => {
    if (text !== "") out.push({ kind, text });
  };
  push("equal", same[0] ?? "");
  for (let i = 0; i < changes.length; ) {
    let { removed = "", added = "" } = changes[i] ?? {};
    let between = same[i + 1] ?? "";
    for (i++; i < changes.length && !WORDS.test(between); i++) {
      const next = changes[i];
      if (!next || !WORDS.test(removed + next.removed) || !WORDS.test(added + next.added)) break;
      removed += between + next.removed;
      added += between + next.added;
      between = same[i + 1] ?? "";
    }
    push("removed", removed);
    push("added", added);
    push("equal", between);
  }
  return out;
}

type Place = InlineSegment & { readonly before: number; readonly after: number };

function place(
  segments: ReadonlyArray<InlineSegment>,
  fromBefore: number,
  fromAfter: number,
): Place[] {
  let [before, after] = [fromBefore, fromAfter];
  return segments.map((segment) => {
    const at = { ...segment, before, after };
    if (segment.kind !== "added") before += segment.text.length;
    if (segment.kind !== "removed") after += segment.text.length;
    return at;
  });
}

/** Where each character of a side is on the other, or -1. */
function mapping(places: ReadonlyArray<Place>, side: "before" | "after", size: number): Int32Array {
  const map = new Int32Array(size).fill(-1);
  const other = side === "before" ? "after" : "before";
  for (const p of places) {
    if (p.kind !== "equal") continue;
    for (let i = 0; i < p.text.length; i++) map[p[side] + i] = p[other] + i;
  }
  return map;
}

/** Whether it is a note link that shows other words than the note's name. */
const hasOtherWords = (c: Construct) =>
  c.kind === "wikilink" && (c.marks[0]?.[1] ?? 0) - c.from > 2;

/** A construct that is drawn, on one side of the line. */
type Drawn = { readonly construct: Construct; readonly changed: boolean };

/**
 * Which inline syntax is drawn as its look, on each side. Only what is whole:
 * new or gone from its first symbol to its last, or there on both sides with
 * the same symbols around words that may have changed. Anything else shows
 * its symbols, since they are, or may be, what changed.
 */
function drawnConstructs(
  places: ReadonlyArray<Place>,
  before: ReadonlyArray<Construct>,
  after: ReadonlyArray<Construct>,
  sizes: readonly [number, number],
) {
  const toAfter = mapping(places, "before", sizes[0]);
  const toBefore = mapping(places, "after", sizes[1]);
  const whole = (map: Int32Array, from: number, to: number, is: (at: number) => boolean) => {
    for (let i = from; i < to; i++) if (!is(map[i] ?? -1)) return false;
    return true;
  };
  const ownWords = (map: Int32Array) => (c: Construct) => whole(map, c.from, c.to, (at) => at < 0);
  const out = {
    before: before.filter(ownWords(toAfter)).map((construct) => ({ construct, changed: true })),
    after: after.filter(ownWords(toBefore)).map((construct) => ({ construct, changed: true })),
  };
  const links: Array<{ readonly was: Range; readonly now: Range }> = [];
  const starts = new Map(before.map((c) => [`${c.kind} ${c.from}`, c]));
  for (const c of after) {
    const was = starts.get(`${c.kind} ${toBefore[c.from] ?? -1}`);
    if (!was) continue;
    // A link's round brackets hold its address: they have to match too.
    const fixed = (x: Construct) =>
      x.target ? [...x.marks, [x.target[0], x.target[0] + 1], [x.to - 1, x.to]] : x.marks;
    const [mine, theirs] = [fixed(c), fixed(was)];
    const meets = mine.every(([from = 0, to = 0], i) => {
      const [wasFrom = -1, wasTo = -1] = theirs[i] ?? [];
      return (
        to - from === wasTo - wasFrom &&
        whole(toBefore.subarray(from, to), 0, to - from, (at) => at >= wasFrom && at < wasTo)
      );
    });
    if (!meets) continue;
    // In a line that changed, what a link opens is always shown.
    const same =
      !c.target &&
      c.to - c.from === was.to - was.from &&
      whole(toBefore, c.from, c.to, (at) => at >= 0);
    if (c.kind === "wikilink" && (!same || hasOtherWords(c))) continue;
    out.before.push({ construct: was, changed: !same });
    out.after.push({ construct: c, changed: !same });
    if (was.target && c.target) links.push({ was: was.target, now: c.target });
  }
  return { ...out, links };
}

type Look = Pick<Piece, "drawn" | "strong" | "em" | "code" | "link" | "target" | "href">;

/** The look of each stretch of a side, cut wherever it changes. */
function looks(
  text: string,
  drawn: ReadonlyArray<Drawn>,
  hides: (c: Construct) => boolean,
): ReadonlyArray<{ readonly to: number; readonly look: Look }> {
  const kept = drawn.filter((d) => !(d.changed && hides(d.construct)));
  if (kept.length === 0) return [{ to: text.length, look: {} }];
  const cuts = new Set([text.length]);
  for (const { construct: c } of kept) {
    for (const [from, to] of [[c.from, c.to] as const, ...c.marks, ...(c.target ? [c.target] : [])])
      cuts.add(from).add(to);
  }
  const ordered = [...cuts].filter((at) => at > 0).sort((x, y) => x - y);
  let from = 0;
  let open: ReadonlyArray<Drawn> = [];
  let next = 0;
  const starts = [...kept].sort((x, y) => x.construct.from - y.construct.from);
  return ordered.map((to) => {
    open = open.filter((d) => d.construct.to > from);
    for (; (starts[next]?.construct.from ?? Number.POSITIVE_INFINITY) <= from; next++) {
      const d = starts[next];
      if (d) open = [...open, d];
    }
    const look: { -readonly [K in keyof Look]: Look[K] } = {};
    for (const { construct: c, changed } of open) {
      const inTarget = c.target && from >= c.target[0];
      if (c.marks.some(([a, b]) => from >= a && from < b)) look.drawn = "mark";
      // An address that is new, or beside new words, is shown. One that is as
      // it was is only in the hover.
      else if (inTarget && !changed) look.drawn = "mark";
      if (inTarget) look.target = true;
      else if (c.kind === "link" || c.kind === "wikilink") look.link = true;
      else look[c.kind] = true;
      if (c.target && !changed) look.href = text.slice(c.target[0] + 1, c.target[1] - 1);
      if (hasOtherWords(c)) look.href = text.slice(c.from + 2, (c.marks[0]?.[1] ?? 0) - 1);
    }
    from = to;
    return { to, look };
  });
}

/** Cuts places where the look on their own side changes. */
function pieces(
  places: ReadonlyArray<Place>,
  before: ReturnType<typeof looks>,
  after: ReturnType<typeof looks>,
): Piece[] {
  const out: Piece[] = [];
  const at = { before: 0, after: 0 };
  for (const p of places) {
    const side = p.kind === "removed" ? "before" : "after";
    const list = side === "before" ? before : after;
    for (let done = 0; done < p.text.length; ) {
      const from = p[side] + done;
      while ((list[at[side]]?.to ?? Number.POSITIVE_INFINITY) <= from) at[side]++;
      const stretch = list[at[side]];
      const size = Math.min(p.text.length - done, (stretch?.to ?? from) - from || p.text.length);
      out.push({
        kind: p.kind,
        text: p.text.slice(done, done + size),
        ...stretch?.look,
      });
      done += size;
    }
  }
  return out;
}

/** A link whose address changed shows the old one whole, then the new one:
 *  marks inside an address would make a third that is neither. */
function wholeTargets(
  places: ReadonlyArray<Place>,
  before: string,
  after: string,
  links: ReadonlyArray<{ readonly was: Range; readonly now: Range }>,
): ReadonlyArray<Place> {
  const swaps = links.flatMap(({ was, now }) => {
    // Inside the brackets.
    const [from, to] = [was[0] + 1, now[0] + 1];
    const old = before.slice(from, was[1] - 1);
    const address = after.slice(to, now[1] - 1);
    return old === address ? [] : [{ from, to, old, now: address }];
  });
  if (swaps.length === 0) return places;
  const segments: InlineSegment[] = [];
  let [a, b] = [places[0]?.before ?? 0, places[0]?.after ?? 0];
  const between = (toA: number, toB: number) => {
    // What is outside the addresses keeps its marks: the brackets around each
    // are on both sides, so no piece runs across one.
    for (const p of places) {
      const inA = p.kind !== "added" && p.before + p.text.length > a && p.before < toA;
      const inB = p.kind !== "removed" && p.after + p.text.length > b && p.after < toB;
      if (!inA && !inB) continue;
      const side = p.kind === "removed" ? "before" : "after";
      const [lo, hi] = side === "before" ? [a, toA] : [b, toB];
      const text = p.text.slice(Math.max(0, lo - p[side]), Math.max(0, hi - p[side]));
      if (text !== "") segments.push({ kind: p.kind, text });
    }
  };
  const start = [a, b] as const;
  for (const s of swaps.sort((x, y) => x.to - y.to)) {
    between(s.from, s.to);
    segments.push({ kind: "removed", text: s.old }, { kind: "added", text: s.now });
    a = s.from + s.old.length;
    b = s.to + s.now.length;
  }
  between(before.length, after.length);
  return place(segments, start[0], start[1]);
}

const PLAIN = { mode: "raw", heading: 0, quotes: 0, indent: 0, item: false } as const;

/** Emphasis that would look the same as the text around it. */
const lost = (heading: number, quotes: number) => (c: Construct) =>
  c.kind === "wikilink" || (c.kind === "strong" && heading > 0) || (c.kind === "em" && quotes > 0);

/** The line's shape, from the leading symbols that are drawn. */
function shape(drawn: ReadonlyArray<PrefixPart>, heading: PrefixPart | undefined) {
  return {
    heading: heading ? heading.text.length - 1 : 0,
    quotes: drawn.filter((part) => part.kind === "quote").length,
    indent: drawn.find((part) => part.kind === "indent")?.text.length ?? 0,
    item: drawn.some((part) => part.kind === "bullet" || part.kind === "number"),
  };
}

const isHeading = (part: PrefixPart) => part.kind === "heading";

/** A row of the diff as it shows. */
export function markLine(row: DiffRow): MarkedLine {
  if (row.kind === "edited") return markEdited(row);
  const { kind, text } = row;
  const whole = { kind, text };
  const read = kind === "removed" ? row.was : row.now;
  const { mode } = read;
  // A line that reads as something else once saved is shown raw, as neither.
  if (kind === "equal" && row.turned) {
    return { ...PLAIN, mode: read.block === "code" ? "code" : "raw", pieces: [whole] };
  }
  if (mode === "fence" || mode === "fence-end") {
    // A fence that comes or goes is a change like any other, and shows.
    // So does one that opened a block and now ends one.
    if (kind !== "equal" || row.was.mode !== mode) {
      return { ...PLAIN, mode: "code", pieces: [whole] };
    }
    const pieces: Piece[] = [{ kind, text: "```", drawn: "fence" }];
    if (text.length > 3) pieces.push({ kind, text: text.slice(3) });
    return { ...PLAIN, mode: "fence", pieces };
  }
  if (mode === "rule" && kind === "equal") {
    return { ...PLAIN, mode, pieces: [{ ...whole, drawn: "rule" }] };
  }
  if (mode !== "text" && mode !== "list") return { ...PLAIN, mode, pieces: [whole] };

  const { parts, length } = readPrefix(text, read);
  // Nothing but symbols: drawn, a new line would hold nothing to read.
  if (kind !== "equal" && length > 0 && length === text.length) {
    return { ...PLAIN, mode, pieces: [whole] };
  }
  const lineShape = shape(parts, parts.find(isHeading));
  const drawn = readInline(text.slice(length), length).map((construct) => ({
    construct,
    changed: kind !== "equal",
  }));
  const cut = looks(text, drawn, lost(lineShape.heading, lineShape.quotes));
  const rest = place([{ kind, text: text.slice(length) }], length, length);
  return {
    mode,
    ...lineShape,
    pieces: [...prefixPieces(parts, kind), ...pieces(rest, cut, cut)],
  };
}

const prefixPieces = (parts: ReadonlyArray<PrefixPart>, kind: Piece["kind"]): Piece[] =>
  parts.map((part) => {
    const piece = { kind, text: part.text };
    // A number is its own text, and stays it.
    if (part.kind === "number") return { ...piece, number: true };
    if (part.kind === "spaces") return { ...piece, spaces: true };
    return { ...piece, drawn: part.kind };
  });

function markEdited(row: Extract<DiffRow, { kind: "edited" }>): MarkedLine {
  const [before, after] = [row.removed, row.text];
  const formatted = ({ mode }: NoteLine) => mode === "text" || mode === "list";
  if (!formatted(row.was) || !formatted(row.now)) {
    const mode = row.was.block === "code" && row.now.block === "code" ? "code" : "raw";
    return { ...PLAIN, mode, pieces: changedWords(before, after) };
  }
  const [was, now] = [readPrefix(before, row.was), readPrefix(after, row.now)];
  // The symbols both start with are drawn; from the first that differs, they
  // are what changed, and show.
  let shared = 0;
  while (
    shared < was.parts.length &&
    was.parts[shared]?.kind === now.parts[shared]?.kind &&
    was.parts[shared]?.text === now.parts[shared]?.text
  )
    shared++;
  const drawn = now.parts.slice(0, shared);
  const at = drawn.reduce((sum, part) => sum + part.text.length, 0);
  const lineShape = shape(drawn, now.parts.find(isHeading));
  const wasHeading = shape(drawn, was.parts.find(isHeading)).heading;
  const left: InlineSegment[] = [
    { kind: "removed" as const, text: before.slice(at, was.length) },
    { kind: "added" as const, text: after.slice(at, now.length) },
  ].filter((segment) => segment.text !== "");

  const words = place(
    changedWords(before.slice(was.length), after.slice(now.length)),
    was.length,
    now.length,
  );
  const constructs = drawnConstructs(
    words,
    readInline(before.slice(was.length), was.length),
    readInline(after.slice(now.length), now.length),
    [before.length, after.length],
  );
  const rest = wholeTargets(words, before, after, constructs.links);
  const hides = lost(lineShape.heading, lineShape.quotes);
  return {
    mode: row.now.mode,
    ...lineShape,
    wasHeading,
    pieces: [
      ...prefixPieces(drawn, "equal"),
      ...left.map((segment) => ({ ...segment, symbols: true })),
      ...pieces(
        rest,
        looks(before, constructs.before, hides),
        looks(after, constructs.after, hides),
      ),
    ],
  };
}
