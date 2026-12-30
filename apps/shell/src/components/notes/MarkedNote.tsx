import { createMemo, createSignal, For, onMount, Show } from "solid-js";
import {
  type DiffRow,
  type DiffSection,
  isChange,
  type LineDiff,
  UNREAD_NOTICE,
} from "@/lib/diff/lines";
import { MarkedRow } from "./MarkedRow";

type Fold = Extract<DiffSection, { kind: "fold" }>;
/** A hunk, or the part of it that a page has room for. */
type HunkPart = {
  readonly kind: "hunk";
  readonly number: number;
  readonly rows: ReadonlyArray<DiffRow>;
  readonly continued: boolean;
};
type Page = ReadonlyArray<Fold | HunkPart>;

/** The most rows built at once: at first, and each time more are asked for. */
const PAGE_ROWS = 1000;
/** Lines laid out as one block; see `Rows`. */
const CHUNK = 100;
/** About a line's height while its block is not laid out: a note's lines wrap,
 *  and every other one is a short gap. */
const ROW_REM = 1.75;
/** A long line takes the room of one row for each this many characters. */
const ROW_CHARS = 250;

const roomOf = (row: DiffRow) =>
  1 + Math.floor((row.text.length + (row.kind === "edited" ? row.removed.length : 0)) / ROW_CHARS);

/** How many of `rows`, from `from` on, the room holds: one at least. */
function fits(rows: ReadonlyArray<DiffRow>, from: number, room: number) {
  let to = from;
  let used = 0;
  while (to < rows.length && (to === from || used < room)) used += roomOf(rows[to++] as DiffRow);
  return { to, used };
}

/** The diff in pages of `PAGE_ROWS` rows, and the page each hunk starts on. A
 *  fold counts as a row; a long hunk runs over several pages. */
function paginate(diff: LineDiff): { pages: ReadonlyArray<Page>; startsOn: ReadonlyArray<number> } {
  const pages: Array<Array<Fold | HunkPart>> = [[]];
  // By hunk number.
  const startsOn: number[] = [];
  let room = PAGE_ROWS;
  const take = (item: Fold | HunkPart, size: number) => {
    pages.at(-1)?.push(item);
    room -= size;
  };
  const turnIfFull = () => {
    if (room > 0) return;
    pages.push([]);
    room = PAGE_ROWS;
  };
  for (const section of diff.sections) {
    turnIfFull();
    if (section.kind === "fold") {
      take(section, 1);
      continue;
    }
    startsOn[section.number] = pages.length - 1;
    for (let from = 0; from < section.rows.length; ) {
      turnIfFull();
      const { to, used } = fits(section.rows, from, room);
      const rows = section.rows.slice(from, to);
      take({ kind: "hunk", number: section.number, rows, continued: from > 0 }, used);
      from = to;
    }
  }
  return { pages, startsOn };
}

/** What the pages from `from` on hold, in words; null when there are none. */
function notShown(pages: ReadonlyArray<Page>, from: number): string | null {
  let rows = 0;
  let changed = 0;
  for (const item of pages.slice(from).flat()) {
    rows += item.rows.length;
    if (item.kind === "hunk") changed += item.rows.filter(isChange).length;
  }
  if (rows === 0) return null;
  const which =
    changed === rows
      ? rows === 1
        ? ", a changed one"
        : ", all of them changed"
      : changed === 0
        ? ", none of them changed"
        : `, ${changed.toLocaleString("en")} of them changed`;
  return `${plural(rows, "line")} not shown yet${which}`;
}

/** What the marked text leaves unsaid. */
function aboutDiff({ approximate, unread, lineEndings, hunks }: LineDiff): string | null {
  const said = [
    approximate && "Too much changed to line up exactly, so this is approximate.",
    unread && UNREAD_NOTICE,
    lineEndings && hunks > 0 && "Some line endings change too, which the text does not show.",
  ].filter(Boolean);
  return said.length > 0 ? said.join(" ") : null;
}

/** Which pages of a diff are built. Only so many rows are at once, or a huge
 *  body would freeze the page. */
export function createPages(diff: () => LineDiff) {
  const paged = createMemo(() => paginate(diff()));
  const [built, setBuilt] = createSignal(1);
  const pageOf = (hunk: number) => paged().startsOn[hunk] ?? 0;
  return {
    /** What the marks do not show about the diff, in words, or null. */
    about: createMemo(() => aboutDiff(diff())),
    shown: () => paged().pages.slice(0, built()),
    /** What is not built yet, in words, or null. */
    rest: createMemo(() => notShown(paged().pages, built())),
    /** Builds one more page and says which. */
    more: () => setBuilt((n) => n + 1) - 1,
    isBuilt: (hunk: number) => pageOf(hunk) < built(),
    buildTo: (hunk: number) => {
      setBuilt((n) => Math.max(n, pageOf(hunk) + 1));
    },
  };
}

/**
 * A diff that reads like the note: its text in the note's own type, with what
 * changed marked in it and the unchanged lines between changes folded away.
 * The review queue, History and a save conflict all show this.
 */
export function MarkedNote(props: {
  readonly pages: ReturnType<typeof createPages>;
  /** How many changes there are. */
  readonly hunks: number;
  /** Whether lines that mix directions show in their saved order. */
  readonly saved: boolean;
  /** `pages.about()` is said above the note already. */
  readonly saidAbove?: boolean;
  /** The change just jumped to. */
  readonly ringed?: number | null;
  readonly hunkRef?: (hunk: number, el: HTMLElement) => void;
}) {
  const pageEls: HTMLElement[] = [];
  return (
    <div class="marked-note">
      <Show when={!props.saidAbove && props.pages.about()}>
        {(words) => (
          <p role="note" class="m-0 mb-3 font-sans text-caption text-fg-secondary">
            {words()}
          </p>
        )}
      </Show>
      <For each={props.pages.shown()}>
        {(page, index) => (
          <div
            ref={(el) => {
              pageEls[index()] = el;
            }}
            tabIndex={-1}
            class="focus-visible:outline-none"
          >
            <For each={page}>
              {(item) =>
                item.kind === "fold" ? (
                  <FoldedRows rows={item.rows} saved={props.saved} />
                ) : (
                  <Hunk
                    part={item}
                    of={props.hunks}
                    saved={props.saved}
                    ringed={!item.continued && props.ringed === item.number}
                    ref={(el) => {
                      if (!item.continued) props.hunkRef?.(item.number, el);
                    }}
                  />
                )
              }
            </For>
          </div>
        )}
      </For>
      <Show when={props.pages.rest()}>
        {(words) => (
          <GapButton
            words={words()}
            verb="Show more:"
            onClick={() => pageEls[props.pages.more()]?.focus({ preventScroll: true })}
          />
        )}
      </Show>
    </div>
  );
}

export function plural(n: number, noun: string): string {
  return `${n.toLocaleString("en")} ${noun}${n === 1 ? "" : "s"}`;
}

function Hunk(props: {
  part: HunkPart;
  of: number;
  saved: boolean;
  ringed: boolean;
  ref: (el: HTMLElement) => void;
}) {
  return (
    // biome-ignore lint/a11y/useSemanticElements: a fieldset groups form fields; this groups lines.
    <div
      ref={(el) => props.ref(el)}
      role="group"
      tabIndex={-1}
      aria-label={`Change ${props.part.number} of ${props.of}${props.part.continued ? ", continued" : ""}`}
      class="marked-hunk rounded-sm"
      // The ring is the focus cue here, and it is brief: the hunk is a place
      // to read from, not a control. It does not move, so reduced motion needs
      // nothing different.
      classList={{
        "outline outline-2 outline-accent-ink outline-offset-2": props.ringed,
        "focus-visible:outline-none": !props.ringed,
      }}
    >
      <Rows rows={props.part.rows} saved={props.saved} />
    </div>
  );
}

/** A row standing in for lines that are not there, to bring them in. */
function GapButton(props: { words: string; verb: string; onClick: () => void }) {
  return (
    <button
      type="button"
      aria-label={`${props.verb} ${props.words}`}
      onClick={() => props.onClick()}
      class="marked-gap focus-ring"
    >
      {props.words}
    </button>
  );
}

/** Unchanged lines left out, until they are asked for. */
function FoldedRows(props: { rows: ReadonlyArray<DiffRow>; saved: boolean }) {
  const [open, setOpen] = createSignal(false);
  const first = createMemo(() => fits(props.rows, 0, PAGE_ROWS).to);
  return (
    <Show
      when={open()}
      fallback={
        <GapButton
          words={plural(props.rows.length, "unchanged line")}
          verb="Show"
          onClick={() => setOpen(true)}
        />
      }
    >
      <Unfolded rows={props.rows.slice(0, first())} saved={props.saved} />
      <Show when={props.rows.length > first()}>
        <FoldedRows rows={props.rows.slice(first())} saved={props.saved} />
      </Show>
    </Show>
  );
}

/** The lines a fold held. They take the focus its button had. */
function Unfolded(props: { rows: ReadonlyArray<DiffRow>; saved: boolean }) {
  let el: HTMLDivElement | undefined;
  onMount(() => el?.focus({ preventScroll: true }));
  return (
    // biome-ignore lint/a11y/useSemanticElements: a fieldset groups form fields; this groups lines.
    <div
      ref={el}
      role="group"
      tabIndex={-1}
      aria-label="Unchanged lines"
      class="focus-visible:outline-none"
    >
      <Rows rows={props.rows} saved={props.saved} />
    </div>
  );
}

/**
 * Lines, in blocks the browser lays out only as they come into view: a note
 * rewritten from end to end, or a long gap unfolded, can be thousands of them.
 */
function Rows(props: { rows: ReadonlyArray<DiffRow>; saved: boolean }) {
  const chunks = createMemo(() => {
    const out: Array<ReadonlyArray<DiffRow>> = [];
    for (let i = 0; i < props.rows.length; i += CHUNK) out.push(props.rows.slice(i, i + CHUNK));
    return out;
  });
  const renderRow = (row: DiffRow) => <MarkedRow row={row} saved={props.saved} />;
  return (
    <Show when={chunks().length > 1} fallback={<For each={props.rows}>{renderRow}</For>}>
      <For each={chunks()}>
        {(chunk) => (
          <div
            class="marked-block"
            style={{
              "contain-intrinsic-height": `auto ${chunk.length * ROW_REM}rem`,
            }}
          >
            <For each={chunk}>{renderRow}</For>
          </div>
        )}
      </For>
    </Show>
  );
}
