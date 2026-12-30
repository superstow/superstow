import type { JSX } from "solid-js";
import {
  DirectionMark,
  revealPieces,
  savedOrder,
  showHidden,
  standsFor,
} from "@/components/reviewing/hidden-marks";
import { type Revealed, revealedPlain, unseenChange } from "@/lib/diff/hidden";
import { type DiffRow, rowMixes } from "@/lib/diff/lines";
import { type MarkedLine, markLine, type Piece } from "@/lib/diff/marked";

/**
 * One line of a diff as it looks in the note, its changes marked in place:
 * what goes is struck out, what comes is underlined, by the word or by the
 * line. A whole line that comes or goes has a mark in the margin too, solid
 * or dashed. The text is an agent's: it is only ever set as text, a link is
 * words and an address, and nothing here opens, loads or runs.
 *
 * `side` shows one side of an edited line, for a card that sets them apart.
 */
export function MarkedRow(props: {
  readonly row: DiffRow;
  readonly side?: "before" | "after";
  /** Whether a line that mixes directions shows in its saved order. */
  readonly saved?: boolean;
  /** The most characters of it to show, where what holds it says it is cut. */
  readonly most?: number;
}): JSX.Element {
  // A row is made once for its line and never given another.
  const { row, side } = props;
  const line = markLine(row);
  const pieces = side
    ? line.pieces.filter((p) => p.kind !== (side === "before" ? "added" : "removed"))
    : line.pieces;
  const shown = props.most === undefined ? pieces : startOf(pieces, props.most);
  const heading = (side === "before" ? line.wasHeading : undefined) ?? line.heading;
  const mixed = rowMixes(row);
  const order = () => savedOrder(mixed && !!props.saved);
  const whole = row.kind === "added" || row.kind === "removed";
  const empty = row.text === "" && row.kind !== "edited";
  const drawnLine = (
    <div
      class={`marked-line marked-line--${line.mode}`}
      classList={{
        [`marked-line--h${heading}`]: heading > 0,
        "marked-line--item": line.item,
        "marked-line--quote": line.quotes > 0,
        "marked-line--empty": empty,
      }}
      style={{
        "--quotes": line.quotes || undefined,
        "--indent": line.indent || undefined,
      }}
      {...role(heading, line.quotes)}
      data-diff={row.kind === "equal" && row.turned ? "turned" : row.kind}
    >
      {mixed && <DirectionMark />}
      {empty && whole ? (
        // Among other lines of its change, its mark in the margin shows it.
        <Changed kind={row.kind} unseen={!row.alone}>
          <span class="marked-line__none select-none" role="img" aria-label="Empty line">
            empty line
          </span>
        </Changed>
      ) : (
        // Each line takes its direction from its own text, apart from the
        // others, so a right-to-left line reads as one.
        <bdi dir={order().dir ?? "auto"} class={order().class}>
          {renderPieces(shown, line, row.kind !== "edited")}
        </bdi>
      )}
    </div>
  );
  return (
    <>
      {row.notice && !(side === "before" && row.kind === "edited") && (
        <p role="note" class="marked-notice select-none">
          {row.notice}
        </p>
      )}
      {drawnLine}
    </>
  );
}

/** The first `most` characters of a line's pieces. */
function startOf(pieces: ReadonlyArray<Piece>, most: number): ReadonlyArray<Piece> {
  const out: Piece[] = [];
  let left = most;
  for (const piece of pieces) {
    if (left <= 0) break;
    out.push(piece.text.length > left ? { ...piece, text: piece.text.slice(0, left) } : piece);
    left -= piece.text.length;
  }
  return out;
}

function role(heading: number, quotes: number): JSX.HTMLAttributes<HTMLDivElement> {
  if (heading > 0) return { role: "heading", "aria-level": heading };
  // A role ARIA has and these types do not yet.
  const quote = "blockquote" as string as "none";
  return quotes > 0 ? { role: quote } : {};
}

/** A changed part: an insertion or a deletion to a screen reader too, by its
 *  role and never by words beside the note's, which the note could hold. */
function Changed(props: {
  readonly kind: "added" | "removed";
  /** For a screen reader only. */
  readonly unseen?: boolean;
  readonly children: JSX.Element;
}): JSX.Element {
  return props.kind === "added" ? (
    <ins class="marked-added" classList={{ "sr-only": props.unseen }} aria-description="added">
      {props.children}
    </ins>
  ) : (
    <del class="marked-removed" classList={{ "sr-only": props.unseen }} aria-description="removed">
      {props.children}
    </del>
  );
}

function renderPieces(
  pieces: ReadonlyArray<Piece>,
  line: MarkedLine,
  /** The line is new or gone as a whole. */
  whole: boolean,
): JSX.Element {
  const reveal = revealSides(pieces);
  // The first piece of text, past the symbols the line is drawn with.
  const start = pieces.findIndex((p) => !p.drawn);
  const out: JSX.Element[] = [];
  for (let i = 0; i < pieces.length; ) {
    const from = i;
    const kind = pieces[from]?.kind ?? "equal";
    while (i < pieces.length && pieces[i]?.kind === kind) i++;
    const run = pieces.slice(from, i);
    // What the whole changed part says, whatever looks it is cut into.
    const text = run.map((p) => p.text).join("");
    const parts = run.map((piece, n) =>
      renderPiece(piece, reveal(from + n), {
        changed: kind !== "equal",
        code: line.mode === "code",
        blank: /^\s+$/.test(text),
        first: from + n === start,
        last: from + n === pieces.length - 1,
        whole,
      }),
    );
    out.push(kind === "equal" ? parts : <Changed kind={kind}>{parts}</Changed>);
  }
  return out;
}

/** Each piece's text with its hidden characters named, judged by its real
 *  neighbours: those on the side it is on, or on both. */
function revealSides(pieces: ReadonlyArray<Piece>) {
  const of = (skip: Piece["kind"]) =>
    revealPieces(pieces.map((p) => (p.kind === skip ? "" : p.text)));
  const before = of("added");
  const after = pieces.some((p) => p.kind !== "equal") ? of("removed") : before;
  const marks = (parts: ReadonlyArray<Revealed>) =>
    parts.filter((part) => typeof part !== "string").length;
  return (i: number): ReadonlyArray<Revealed> => {
    const [was, now] = [before[i] ?? [], after[i] ?? []];
    const kind = pieces[i]?.kind;
    if (kind === "removed") return was;
    // On both sides, a character hidden on either is marked.
    return kind === "equal" && marks(was) > marks(now) ? was : now;
  };
}

type Around = {
  readonly changed: boolean;
  readonly code: boolean;
  /** The whole changed part is spaces. */
  readonly blank: boolean;
  readonly first: boolean;
  readonly last: boolean;
  /** The line is new or gone as a whole. */
  readonly whole: boolean;
};

function renderPiece(piece: Piece, revealed: ReadonlyArray<Revealed>, around: Around): JSX.Element {
  if (piece.drawn) return drawSymbol(piece);
  const parts = (around.changed && unseenChange(piece.text)) || revealed;
  let text: JSX.Element = withSpaces(parts, piece.spaces ? { ...around, blank: true } : around);
  // Alone, an accent would sit on the letter before it, which did not change.
  if (around.changed && /^\p{M}/u.test(piece.text)) {
    text = [<span aria-hidden="true">{"\u25CC"}</span>, text];
  }
  if (piece.code) text = <code>{text}</code>;
  if (piece.em) text = <em>{text}</em>;
  if (piece.strong) text = <strong>{text}</strong>;
  if (piece.link) {
    text = (
      <span class="marked-link" title={piece.href && revealedPlain(piece.href)}>
        {text}
      </span>
    );
  }
  if (piece.symbols) text = <span class="marked-symbols">{text}</span>;
  if (piece.number) text = <span class="marked-number">{text}</span>;
  if (piece.target) {
    const starts = piece.text.startsWith("(");
    text = [
      // The line breaks before an address, not inside the words it follows.
      starts && <wbr />,
      <span class="marked-target" classList={{ "marked-target--start": starts }}>
        {text}
      </span>,
    ];
  }
  return text;
}

/** A symbol as what it stands for. A copy has the symbol. */
function drawSymbol(piece: Piece): JSX.Element {
  const symbol = standsFor(piece.text);
  switch (piece.drawn) {
    case "bullet":
      return (
        <span class="marked-bullet" {...symbol}>
          {"\u2022"}
        </span>
      );
    case "task": {
      const done = piece.text[1] !== " ";
      return (
        <span
          class="marked-task"
          role="img"
          aria-label={done ? "Done:" : "To do:"}
          data-done={done ? "" : undefined}
          {...symbol}
        />
      );
    }
    case "rule":
      return <span class="marked-rule" role="img" aria-label="Rule" {...symbol} />;
    default:
      return <span data-symbol={piece.drawn} {...symbol} />;
  }
}

const SPACE_NAMES: Readonly<Record<string, string>> = {
  " ": "space",
  "\t": "tab",
  "\u3000": "wide space",
};
const GLYPHS: Readonly<Record<string, string>> = {
  " ": "\u00B7",
  "\t": "\u2192",
  "\u3000": "\u25A1",
};
const glyphs = (spaces: string) => Array.from(spaces, (c) => GLYPHS[c] ?? c).join("");

/** A gap wider than this many spaces is told, not left as a gap or drawn one
 *  by one: it would push the words after it out of sight. */
const WIDE_GAP = 48;
/** The most marks one piece of a line is cut up for. Past it they are written
 *  out in one go: each would be parts of the page to make. */
const MANY_MARKS = 100;

type Shown = Revealed | { readonly kind: "spaces"; readonly text: string };

/** "3 spaces, 1 tab". */
function nameSpaces(text: string): string {
  const counts = new Map<string, number>();
  for (const c of text) counts.set(c, (counts.get(c) ?? 0) + 1);
  return [...counts]
    .map(([c, n]) => `${n} ${SPACE_NAMES[c] ?? "space"}${n === 1 ? "" : "s"}`)
    .join(", ");
}

/**
 * Text with the spaces a reader would miss set apart: in changed text any run
 * of them, any at an end of the line, and a change that is nothing else, and
 * everywhere a very wide gap. A new line of code keeps its indent, which shows
 * as one.
 */
function withSpaces(parts: ReadonlyArray<Revealed>, around: Around): JSX.Element {
  const shown: Shown[] = parts.flatMap((part, n): ReadonlyArray<Shown> => {
    if (typeof part !== "string") return [part];
    const out: Shown[] = [];
    let at = 0;
    for (const { 0: run, index } of part.matchAll(/\s+/g)) {
      const starts = around.first && n === 0 && index === 0;
      const ends = around.last && n === parts.length - 1 && index + run.length === part.length;
      const missed = starts ? !(around.code && around.whole) : ends || run !== " ";
      const width = run.length + 7 * (run.split("\t").length - 1);
      if (!around.blank && !(around.changed && missed) && width <= WIDE_GAP) continue;
      if (index > at) out.push(part.slice(at, index));
      out.push({ kind: "spaces", text: run });
      at = index + run.length;
    }
    if (at < part.length) out.push(part.slice(at));
    return out;
  });
  if (shown.length > MANY_MARKS) return <WrittenOut parts={shown} />;
  return shown.map((part) =>
    typeof part === "object" && part.kind === "spaces" ? (
      <Spaces text={part.text} />
    ) : (
      showHidden([part])
    ),
  );
}

function Spaces(props: { readonly text: string }): JSX.Element {
  const said = nameSpaces(props.text);
  if (props.text.length > WIDE_GAP) {
    return showHidden([{ kind: "hidden", label: said, title: said, text: props.text }]);
  }
  return (
    <span
      class="marked-spaces"
      role="img"
      aria-label={said}
      title={said}
      {...standsFor(props.text)}
    >
      {glyphs(props.text)}
    </span>
  );
}

/** Text with so many marks in it that they are written out as text. */
function WrittenOut(props: { readonly parts: ReadonlyArray<Shown> }): JSX.Element {
  const write = (part: Shown): string => {
    if (typeof part === "string") return part;
    if (part.kind === "hidden") return `[${part.label}]`;
    if (part.kind === "mixed") return `${part.text}[mixed letters]`;
    return part.text.length > WIDE_GAP ? `[${nameSpaces(part.text)}]` : glyphs(part.text);
  };
  const saved = props.parts.map((part) => (typeof part === "string" ? part : part.text)).join("");
  return <span {...standsFor(saved)}>{props.parts.map(write).join("")}</span>;
}
