import { createMemo, createSignal, type JSX, onCleanup, Show } from "solid-js";
import { DocumentScroll } from "@/components/notes/DocumentScroll";
import { createPages, MarkedNote, plural } from "@/components/notes/MarkedNote";
import { PaperSheet } from "@/components/notes/PaperSheet";
import { mixesDirections, revealedPlain } from "@/lib/diff/hidden";
import { type LineDiff, rowMixes } from "@/lib/diff/lines";
import { displayCombo, useShortcutScope } from "@/lib/keyboard/registry";
import { DirectionMark, SavedOrderToggle, showText } from "./hidden-marks";
import { ShortcutsPanel } from "./ShortcutsPanel";

type Props = {
  /** The note as it is now against the proposed or edited body. */
  diff: LineDiff;
  /** The target note's path, when known. */
  path: string | null;
  /** Mono meta line under the paper top — mirrors the editor's. */
  meta?: JSX.Element;
};

/** How long a hunk that was jumped to keeps its ring. */
const RING_MS = 1200;
/** Room kept above a hunk that was jumped to, for its ring. */
const JUMP_GAP = 12;
const PREV_KEY = "[";
const NEXT_KEY = "]";

/**
 * Read-only "Changes" view for an edit proposal: the note as it reads, with
 * what would change marked in it, and a way to step through the changes. The
 * text is an agent's, so it is only ever set as text. Editing happens in the
 * Result view (the real editor).
 */
export function SuggestionView(props: Props) {
  let scroller: HTMLDivElement | undefined;
  // By hunk number.
  const hunkEls = new Map<number, HTMLElement>();
  const [ringed, setRinged] = createSignal<number | null>(null);
  // The change last jumped to, for the count.
  const [at, setAt] = createSignal<number | null>(null);
  const [shortcutsOpen, setShortcutsOpen] = createSignal(false);
  const [saved, setSaved] = createSignal(false);
  // Whether any line may show its words out of saved order.
  const anyMixed = createMemo(() =>
    props.diff.sections.some((section) => section.rows.some(rowMixes)),
  );

  const pages = createPages(() => props.diff);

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
      while (n < props.diff.hunks && pages.isBuilt(n) && top(n) <= edge + 1) n++;
      return n;
    }
    for (let n = props.diff.hunks; n > 0; n--) if (pages.isBuilt(n) && top(n) < edge - 1) return n;
    return 1;
  }

  function jump(step: 1 | -1): HTMLElement | undefined {
    if (!scroller || props.diff.hunks === 0) return undefined;
    const to = Math.max(1, Math.min(props.diff.hunks, target(step, scroller)));
    // Build up to it: the next change may not be built yet.
    pages.buildTo(to);
    const el = hunkEls.get(to);
    if (!el) return undefined;
    scroller.scrollTop +=
      el.getBoundingClientRect().top - scroller.getBoundingClientRect().top - JUMP_GAP;
    current = to;
    leftAt = scroller.scrollTop;
    setRinged(to);
    setAt(to);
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
          <span class="shrink-0" data-testid="diff-count">
            {at() === null
              ? plural(props.diff.hunks, "change")
              : `${at()?.toLocaleString("en")} of ${plural(props.diff.hunks, "change")}`}
          </span>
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
      <Show when={pages.about() !== null || pages.rest() !== null}>
        <p
          role="note"
          class="m-0 px-4 py-1.5 border-b border-hairline-2 font-sans text-caption text-fg-secondary"
        >
          {pages.about()} <Show when={pages.rest()}>{(words) => <>{words()}.</>}</Show>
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
                {props.diff.lineEndings ? "Only line endings changed." : "No changes to the body."}
              </p>
            }
          >
            <MarkedNote
              pages={pages}
              saidAbove
              hunks={props.diff.hunks}
              saved={saved()}
              ringed={ringed()}
              hunkRef={(n, el) => hunkEls.set(n, el)}
            />
          </Show>
        </PaperSheet>
      </DocumentScroll>

      <ShortcutsPanel open={shortcutsOpen()} onClose={() => setShortcutsOpen(false)} />
    </div>
  );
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
