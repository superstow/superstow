import { createMemo, createSignal, For, type JSX, onCleanup, onMount, Show } from "solid-js";
import { DocumentScroll } from "@/components/notes/DocumentScroll";
import { PaperSheet } from "@/components/notes/PaperSheet";
import type { InlineSegment } from "@/lib/diff/inline";
import type { DiffRow, DiffSection, LineDiff } from "@/lib/diff/lines";
import { displayCombo, useShortcutScope } from "@/lib/keyboard/registry";
import { ShortcutsPanel } from "./ShortcutsPanel";

type Props = {
  /** The note as it is now against the proposed or edited body. */
  diff: LineDiff;
  /** The target note's path, when known. */
  path: string | null;
  /** Mono meta line under the paper top — mirrors the editor's. */
  meta?: JSX.Element;
};

type HunkSection = Extract<DiffSection, { kind: "hunk" }>;

/** How long a hunk that was jumped to keeps its ring. */
const RING_MS = 1200;
/** Room kept above a hunk that was jumped to, for its ring. */
const JUMP_GAP = 12;
/** Rows laid out as one block; see `Rows`. */
const CHUNK = 100;
/** A row's height while its block is not laid out: one line of `text-code`. */
const ROW_REM = 1.3125;

const PREV_KEY = "[";
const NEXT_KEY = "]";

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
      for (let n = 1; n <= props.diff.hunks; n++) if (top(n) > edge + 1) return n;
      return props.diff.hunks;
    }
    for (let n = props.diff.hunks; n > 0; n--) if (top(n) < edge - 1) return n;
    return 1;
  }

  function jump(step: 1 | -1): HTMLElement | undefined {
    if (!scroller || props.diff.hunks === 0) return undefined;
    const to = Math.max(1, Math.min(props.diff.hunks, target(step, scroller)));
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
        group: "Navigation",
        handler: () => jumpByKey(1),
      },
      {
        keys: PREV_KEY,
        description: "Previous change",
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
          <span class="min-w-0 truncate text-fg-secondary" title={props.path ?? undefined}>
            {props.path}
          </span>
        </Show>
        <span class="flex-1" />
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
            <div class="font-mono text-code" style={{ "--diff-number": numberWidth() }}>
              <For each={props.diff.sections}>
                {(section) => (
                  <Show
                    when={section.kind === "hunk" && section}
                    fallback={<Fold rows={section.rows} />}
                  >
                    {(hunk) => (
                      <Hunk
                        hunk={hunk()}
                        of={props.diff.hunks}
                        ringed={ringed() === hunk().number}
                        ref={(el) => hunkEls.set(hunk().number, el)}
                      />
                    )}
                  </Show>
                )}
              </For>
            </div>
          </Show>
        </PaperSheet>
      </DocumentScroll>

      <ShortcutsPanel open={shortcutsOpen()} onClose={() => setShortcutsOpen(false)} />
    </div>
  );
}

function plural(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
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
  hunk: HunkSection;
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
      aria-label={`Change ${props.hunk.number} of ${props.of}`}
      class="rounded-sm"
      // The ring is the focus cue here, and it is brief: the hunk is a place
      // to read from, not a control. It does not move, so reduced motion needs
      // nothing different.
      classList={{
        "outline outline-2 outline-accent-ink outline-offset-2": props.ringed,
        "focus-visible:outline-none": !props.ringed,
      }}
    >
      <Rows rows={props.hunk.rows} />
    </div>
  );
}

/** Unchanged lines left out, until they are asked for. */
function Fold(props: { rows: ReadonlyArray<DiffRow> }) {
  const [open, setOpen] = createSignal(false);
  return (
    <Show
      when={open()}
      fallback={
        <button
          type="button"
          aria-label={`Show ${plural(props.rows.length, "unchanged line")}`}
          onClick={() => setOpen(true)}
          class="w-full my-1 px-2 py-1 rounded-sm cursor-pointer text-left font-mono text-[11.5px] text-fg-tertiary hover:text-fg bg-ink-04 hover:bg-ink-06 focus-ring border-none"
        >
          ... {plural(props.rows.length, "unchanged line")}
        </button>
      }
    >
      <Unfolded rows={props.rows} />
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
const TEXT = "whitespace-pre-wrap [overflow-wrap:anywhere] pr-2";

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
        {row.kind !== "equal" && row.words ? <For each={row.words}>{renderWord}</For> : row.text}
      </span>
    </div>
  );
}

function renderWord(segment: InlineSegment) {
  if (segment.kind === "added") {
    return <ins class="no-underline rounded-sm bg-diff-add-strong">{segment.text}</ins>;
  }
  if (segment.kind === "removed") {
    return <del class="no-underline rounded-sm bg-diff-remove-strong">{segment.text}</del>;
  }
  return segment.text;
}
