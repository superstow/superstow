import {
  createContext,
  createMemo,
  createSignal,
  For,
  type JSX,
  onCleanup,
  onMount,
  Show,
  useContext,
} from "solid-js";
import { DocumentScroll } from "@/components/notes/DocumentScroll";
import { PaperSheet } from "@/components/notes/PaperSheet";
import { mixesDirections, revealedPlain } from "@/lib/diff/hidden";
import type { InlineSegment } from "@/lib/diff/inline";
import type { DiffRow, DiffSection, LineDiff } from "@/lib/diff/lines";
import { displayCombo, useShortcutScope } from "@/lib/keyboard/registry";
import {
  DirectionMark,
  revealPieces,
  SavedOrderToggle,
  savedOrder,
  showHidden,
  showText,
} from "./hidden-marks";
import { ShortcutsPanel } from "./ShortcutsPanel";

type Props = {
  /** The note as it is now against the proposed or edited body. */
  diff: LineDiff;
  /** The target note's path, when known. */
  path: string | null;
  /** Mono meta line under the paper top — mirrors the editor's. */
  meta?: JSX.Element;
};

/** Whether lines that mix directions show in their saved order. */
const SavedOrder = createContext<() => boolean>(() => false);

type Fold = Extract<DiffSection, { kind: "fold" }>;
/** A hunk, or the part of it that a page has room for. */
type HunkPart = {
  readonly kind: "hunk";
  readonly number: number;
  readonly rows: ReadonlyArray<DiffRow>;
  readonly continued: boolean;
};
type Page = ReadonlyArray<Fold | HunkPart>;

/** How long a hunk that was jumped to keeps its ring. */
const RING_MS = 1200;
/** Room kept above a hunk that was jumped to, for its ring. */
const JUMP_GAP = 12;
/** The most rows built at once: at first, and each time more are asked for. */
const PAGE_ROWS = 1000;
/** Rows laid out as one block; see `Rows`. */
const CHUNK = 100;
/** A row's height while its block is not laid out: one line of `text-code`. */
const ROW_REM = 1.3125;

const PREV_KEY = "[";
const NEXT_KEY = "]";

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
      const rows = section.rows.slice(from, from + room);
      take({ kind: "hunk", number: section.number, rows, continued: from > 0 }, rows.length);
      from += rows.length;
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
    if (item.kind === "hunk") changed += item.rows.filter((r) => r.kind !== "equal").length;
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

/**
 * Read-only "Changes" view for an edit proposal: a unified diff of the note's
 * markdown source, with the unchanged lines between changes folded away. The
 * text is an agent's, so it is only ever set as text. Editing happens in the
 * Result view (the real editor).
 */
export function SuggestionView(props: Props) {
  let scroller: HTMLDivElement | undefined;
  // By hunk number.
  const hunkEls = new Map<number, HTMLElement>();
  const [ringed, setRinged] = createSignal<number | null>(null);
  const [shortcutsOpen, setShortcutsOpen] = createSignal(false);
  const [saved, setSaved] = createSignal(false);
  // Whether any line may show its words out of saved order.
  const anyMixed = createMemo(() =>
    props.diff.sections.some((section) => section.rows.some((row) => mixesDirections(row.text))),
  );

  // Only so many rows are built at once, or a huge body would freeze the page.
  const paged = createMemo(() => paginate(props.diff));
  const [pagesBuilt, setPagesBuilt] = createSignal(1);
  const pageEls: HTMLElement[] = [];
  const rest = createMemo(() => notShown(paged().pages, pagesBuilt()));
  const isBuilt = (n: number) => (paged().startsOn[n] ?? 0) < pagesBuilt();

  function showMore() {
    const next = pagesBuilt();
    setPagesBuilt(next + 1);
    pageEls[next]?.focus({ preventScroll: true });
  }

  // The hunk last jumped to, and the scroll position that left. While the
  // scroll is still there the next jump counts from that hunk (the last hunks
  // may not reach the top of the view); once scrolled, from what is in view.
  let current = 0;
  let leftAt = 0;
  let ringTimer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(ringTimer));

  function target(step: 1 | -1, view: HTMLElement): number {
    if (view.scrollTop === leftAt) return current + step;
    const edge = view.getBoundingClientRect().top + JUMP_GAP;
    const top = (n: number) => hunkEls.get(n)?.getBoundingClientRect().top ?? 0;
    if (step === 1) {
      let n = 1;
      while (n < props.diff.hunks && isBuilt(n) && top(n) <= edge + 1) n++;
      return n;
    }
    for (let n = props.diff.hunks; n > 0; n--) if (isBuilt(n) && top(n) < edge - 1) return n;
    return 1;
  }

  function jump(step: 1 | -1): HTMLElement | undefined {
    if (!scroller || props.diff.hunks === 0) return undefined;
    const to = Math.max(1, Math.min(props.diff.hunks, target(step, scroller)));
    // Build up to it: the next change may not be built yet.
    setPagesBuilt((built) => Math.max(built, (paged().startsOn[to] ?? 0) + 1));
    const el = hunkEls.get(to);
    if (!el) return undefined;
    scroller.scrollTop +=
      el.getBoundingClientRect().top - scroller.getBoundingClientRect().top - JUMP_GAP;
    current = to;
    leftAt = scroller.scrollTop;
    setRinged(to);
    clearTimeout(ringTimer);
    ringTimer = setTimeout(() => setRinged(null), RING_MS);
    return el;
  }

  // A key moves the focus along, so reading goes on from the hunk. A button
  // keeps it, to be pressed again.
  const jumpByKey = (step: 1 | -1) => jump(step)?.focus({ preventScroll: true });

  useShortcutScope(
    [
      {
        keys: NEXT_KEY,
        description: "Next change",
        repeats: true,
        group: "Navigation",
        handler: () => jumpByKey(1),
      },
      {
        keys: PREV_KEY,
        description: "Previous change",
        repeats: true,
        group: "Navigation",
        handler: () => jumpByKey(-1),
      },
      {
        keys: "?",
        description: "Toggle shortcuts panel",
        group: "Surface",
        handler: () => setShortcutsOpen((open) => !open),
      },
    ],
    { passThrough: true },
  );

  // Wide enough for the largest line number on either side, plus a gap.
  const numberWidth = createMemo(() => {
    const { sections, added, removed } = props.diff;
    const rows = sections.reduce((n, section) => n + section.rows.length, 0);
    const digits = String(rows - Math.min(added, removed)).length;
    return `calc(${Math.max(2, digits)}ch + 0.75rem)`;
  });

  return (
    <div class="flex flex-col h-full min-h-0" data-testid="suggestion-view">
      <div class="flex items-center gap-4 px-4 py-1.5 border-b border-hairline-2 font-mono text-[11.5px] text-fg-tertiary">
        <Show when={props.path}>
          {(path) => (
            <span class="min-w-0 truncate text-fg-secondary" title={revealedPlain(path())}>
              <Show when={mixesDirections(path())}>
                <DirectionMark />
              </Show>
              <bdi>{showText(path())}</bdi>
            </span>
          )}
        </Show>
        <span class="flex-1" />
        <Show when={anyMixed()}>
          <SavedOrderToggle pressed={saved()} onToggle={() => setSaved((on) => !on)} />
        </Show>
        <Show when={props.diff.hunks > 0}>
          <span class="shrink-0" data-testid="diff-counts">
            <span aria-hidden="true">
              <span class="text-diff-add">+</span>
              {props.diff.added} <span class="text-diff-remove">-</span>
              {props.diff.removed}
            </span>
            <span class="sr-only">
              {plural(props.diff.added, "line")} added, {plural(props.diff.removed, "line")} removed
            </span>
          </span>
          <span class="shrink-0">{plural(props.diff.hunks, "change")}</span>
          <span class="inline-flex gap-0.5 shrink-0">
            <JumpButton
              label="Previous change"
              combo={PREV_KEY}
              icon="i-iconoir-nav-arrow-left"
              onClick={() => jump(-1)}
            />
            <JumpButton
              label="Next change"
              combo={NEXT_KEY}
              icon="i-iconoir-nav-arrow-right"
              onClick={() => jump(1)}
            />
          </span>
        </Show>
        <span class="sr-only" role="status">
          {ringed() === null ? "" : `Change ${ringed()} of ${props.diff.hunks}`}
        </span>
      </div>
      <Show when={rest() !== null || props.diff.approximate}>
        <p
          role="note"
          class="m-0 px-4 py-1.5 border-b border-hairline-2 font-sans text-caption text-fg-secondary"
        >
          <Show when={props.diff.approximate}>
            Too much changed to line up exactly, so this is approximate.{" "}
          </Show>
          <Show when={rest()}>{(words) => <>{words()}.</>}</Show>
        </p>
      </Show>

      <DocumentScroll
        ref={(el) => {
          scroller = el;
        }}
      >
        <PaperSheet>
          <Show when={props.meta}>
            <p class="font-mono text-[11px] text-fg-tertiary tracking-[0.02em] flex gap-[14px] mb-6">
              {props.meta}
            </p>
          </Show>
          <Show
            when={props.diff.hunks > 0}
            fallback={
              <p class="m-0 font-sans text-body text-fg-secondary">
                {props.diff.onlyLineEndings
                  ? "Only line endings changed."
                  : "No changes to the body."}
              </p>
            }
          >
            <SavedOrder.Provider value={saved}>
              <div class="font-mono text-code" style={{ "--diff-number": numberWidth() }}>
                <For each={paged().pages.slice(0, pagesBuilt())}>
                  {(page, index) => (
                    <div
                      ref={(el) => {
                        pageEls[index()] = el;
                      }}
                      tabIndex={-1}
                      class="focus-visible:outline-none"
                    >
                      <For each={page}>
                        {(item) => (
                          <Show
                            when={item.kind === "hunk" && item}
                            fallback={<FoldedRows rows={item.rows} />}
                          >
                            {(part) => (
                              <Hunk
                                part={part()}
                                of={props.diff.hunks}
                                ringed={!part().continued && ringed() === part().number}
                                ref={(el) => {
                                  if (!part().continued) hunkEls.set(part().number, el);
                                }}
                              />
                            )}
                          </Show>
                        )}
                      </For>
                    </div>
                  )}
                </For>
                <Show when={rest()}>
                  {(words) => <GapButton words={words()} verb="Show more:" onClick={showMore} />}
                </Show>
              </div>
            </SavedOrder.Provider>
          </Show>
        </PaperSheet>
      </DocumentScroll>

      <ShortcutsPanel open={shortcutsOpen()} onClose={() => setShortcutsOpen(false)} />
    </div>
  );
}

function plural(n: number, noun: string): string {
  return `${n.toLocaleString("en")} ${noun}${n === 1 ? "" : "s"}`;
}

function JumpButton(props: { label: string; combo: string; icon: string; onClick: () => void }) {
  return (
    <button
      type="button"
      aria-label={props.label}
      title={`${props.label} (${displayCombo(props.combo)})`}
      onClick={() => props.onClick()}
      class="p-1 rounded-sm cursor-pointer text-fg-tertiary hover:text-fg hover:bg-ink-05 focus-ring border-none bg-transparent"
    >
      <span aria-hidden="true" class={`${props.icon} icon-sm`} />
    </button>
  );
}

function Hunk(props: {
  part: HunkPart;
  of: number;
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
      class="rounded-sm"
      // The ring is the focus cue here, and it is brief: the hunk is a place
      // to read from, not a control. It does not move, so reduced motion needs
      // nothing different.
      classList={{
        "outline outline-2 outline-accent-ink outline-offset-2": props.ringed,
        "focus-visible:outline-none": !props.ringed,
      }}
    >
      <Rows rows={props.part.rows} />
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
      class="w-full my-1 px-2 py-1 rounded-sm cursor-pointer text-left font-mono text-[11.5px] text-fg-tertiary hover:text-fg bg-ink-04 hover:bg-ink-06 focus-ring border-none"
    >
      ... {props.words}
    </button>
  );
}

/** Unchanged lines left out, until they are asked for. */
function FoldedRows(props: { rows: ReadonlyArray<DiffRow> }) {
  const [open, setOpen] = createSignal(false);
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
      <Unfolded rows={props.rows.slice(0, PAGE_ROWS)} />
      <Show when={props.rows.length > PAGE_ROWS}>
        <FoldedRows rows={props.rows.slice(PAGE_ROWS)} />
      </Show>
    </Show>
  );
}

/** The lines a fold held. They take the focus its button had. */
function Unfolded(props: { rows: ReadonlyArray<DiffRow> }) {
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
      <Rows rows={props.rows} />
    </div>
  );
}

/**
 * Lines, in blocks the browser lays out only as they come into view: a note
 * rewritten from end to end, or a long gap unfolded, can be thousands of them.
 */
function Rows(props: { rows: ReadonlyArray<DiffRow> }) {
  const chunks = createMemo(() => {
    const out: Array<ReadonlyArray<DiffRow>> = [];
    for (let i = 0; i < props.rows.length; i += CHUNK) out.push(props.rows.slice(i, i + CHUNK));
    return out;
  });
  return (
    <Show when={chunks().length > 1} fallback={<For each={props.rows}>{renderRow}</For>}>
      <For each={chunks()}>
        {(chunk) => (
          <div
            style={{
              "content-visibility": "auto",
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

// On a phone the old line number goes, and its column with it.
const ROW =
  "relative grid grid-cols-[var(--diff-number)_var(--diff-number)_1.5rem_minmax(0,1fr)] max-md:grid-cols-[var(--diff-number)_1.25rem_minmax(0,1fr)]";
const NUMBER = "text-right text-fg-tertiary select-none";
// Spaces take room and wrap: hanging past the edge, their tint would too.
// Stacked marks are clipped to the line, so they cannot cover the next one.
const TEXT = "whitespace-break-spaces [overflow-wrap:anywhere] [overflow:clip] pr-2";

const KINDS = {
  equal: { row: ROW, sign: "", signClass: "", said: "" },
  added: {
    row: `${ROW} bg-diff-add-soft text-fg`,
    sign: "+",
    signClass: "text-diff-add",
    said: "Added: ",
  },
  removed: {
    row: `${ROW} bg-diff-remove-soft text-fg-secondary`,
    sign: "-",
    signClass: "text-diff-remove",
    said: "Removed: ",
  },
} as const;

function renderRow(row: DiffRow) {
  const kind = KINDS[row.kind];
  const saved = useContext(SavedOrder);
  const mixed = mixesDirections(row.text);
  const order = () => savedOrder(mixed && saved());
  return (
    <div class={kind.row} data-diff={row.kind}>
      <span aria-hidden="true" class={`${NUMBER} max-md:hidden`}>
        {"before" in row ? row.before : ""}
      </span>
      <span aria-hidden="true" class={NUMBER}>
        {"after" in row ? row.after : ""}
      </span>
      <span aria-hidden="true" class={`text-center select-none ${kind.signClass}`}>
        {kind.sign}
      </span>
      <span class={TEXT}>
        {kind.said && <span class="sr-only select-none">{kind.said}</span>}
        {mixed && <DirectionMark />}
        {/* Each line takes its direction from its own text, apart from the
            others, so a right-to-left line reads as one. A line that mixes
            directions can be shown in its saved order. */}
        <bdi dir={order().dir ?? "auto"} class={order().class}>
          {row.kind !== "equal" && row.words ? renderWords(row.words) : showText(row.text)}
        </bdi>
      </span>
    </div>
  );
}

// A changed part is set apart from the text around it (an isolate), so the
// parts show in the order they are saved in.
const CHANGED = "no-underline rounded-sm [unicode-bidi:isolate]";

/** The changed words of a line, each part revealed against the whole line. */
function renderWords(words: ReadonlyArray<InlineSegment>) {
  const pieces = revealPieces(words.map((segment) => segment.text));
  return words.map((segment, i) => {
    const text = showHidden(pieces[i] ?? []);
    if (segment.kind === "added") return <ins class={`${CHANGED} bg-diff-add-strong`}>{text}</ins>;
    if (segment.kind === "removed") {
      return <del class={`${CHANGED} bg-diff-remove-strong`}>{text}</del>;
    }
    return text;
  });
}
