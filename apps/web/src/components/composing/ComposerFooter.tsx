import type { Node } from "prosemirror-model";
import { createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import { type SaveState, SaveStatus } from "@/components/primitives/SaveStatus";
import { computeDocStats } from "@/lib/editor/doc-stats";
import {
  type BudgetState,
  formatContextWindow,
  tokenBudgetState,
} from "@/lib/editor/token-estimate";
import {
  WRAPPER_FORMAT_LABELS,
  WRAPPER_FORMATS,
  type WrapperFormat,
} from "@/lib/editor/wrapper-format";

type Props = {
  doc: Node;
  saveState: SaveState;
  /** Estimated token count of the assembled prompt (what copy emits). */
  tokens: number;
  /** Context window for the budget readout; null/0 shows `~N tokens` only. */
  contextWindow: number | null;
  /** Percentage of the window at which the counter goes warm. */
  tokenBudgetWarnAt: number;
  /** The active wrapper format; drives how `onCopy` wraps each ref. */
  wrapperFormat: WrapperFormat;
  /** Called when the user picks a different wrapper format. */
  onWrapperFormatChange: (format: WrapperFormat) => void;
  /**
   * Builds the clipboard payload from the live doc. Returns the string
   * that will be written; an empty string disables the copy button. The
   * footer owns the writeText() call so failure UX (toast / inline
   * feedback) stays colocated with the button.
   */
  onCopy: () => string;
};

const BUDGET_COLOR: Record<BudgetState, string> = {
  neutral: "text-fg-tertiary",
  warm: "text-accent",
  danger: "text-danger",
};

/**
 * Footer strip under the composer editor. Surfaces word/char/ref counts
 * — the rough prompt-budget feel a composer author needs — alongside
 * the save state and a clipboard-copy action that pulls the doc-as-
 * prompt onto the clipboard.
 */
export function ComposerFooter(props: Props) {
  const stats = createMemo(() => computeDocStats(props.doc));
  const [copied, setCopied] = createSignal(false);
  const [copyError, setCopyError] = createSignal(false);

  // Gate on chars rather than words+refs so a doc of only punctuation
  // (or any non-empty text) can still be copied, matching what docToPrompt
  // would actually emit.
  const canCopy = createMemo(() => stats().chars > 0 || stats().refs > 0);

  const budgetState = createMemo<BudgetState>(() =>
    tokenBudgetState(props.tokens, props.contextWindow, props.tokenBudgetWarnAt),
  );
  const tokenLabel = createMemo(() => {
    const count = `~${props.tokens.toLocaleString()}`;
    const window = props.contextWindow;
    const budget = window && window > 0 ? ` / ${formatContextWindow(window)}` : "";
    return `${count}${budget} tokens`;
  });
  // Spoken cue so the budget state isn't conveyed by colour alone. Empty
  // for neutral; rendered as visually-hidden text appended to the visible
  // count for warm/danger so a screen reader reads e.g. "~210,000 / 200K
  // tokens (over budget)".
  const budgetStatusText = createMemo(() => {
    switch (budgetState()) {
      case "danger":
        return "over budget";
      case "warm":
        return "approaching limit";
      default:
        return "";
    }
  });

  let resetTimer: ReturnType<typeof setTimeout> | undefined;
  function scheduleReset(ms: number, fn: () => void) {
    if (resetTimer) clearTimeout(resetTimer);
    resetTimer = setTimeout(fn, ms);
  }
  onCleanup(() => {
    if (resetTimer) clearTimeout(resetTimer);
  });

  async function handleCopy() {
    // Reset stale status before re-attempting so rapid re-clicks don't
    // flash old labels.
    setCopied(false);
    setCopyError(false);
    const text = props.onCopy();
    if (text.length === 0) return;
    try {
      // writeText must be called inside the user-gesture frame; the
      // synchronous call here preserves the gesture even though the
      // promise resolves later. Don't reorder this with an awaited
      // computation of `text`.
      await navigator.clipboard.writeText(text);
      setCopied(true);
      scheduleReset(1500, () => setCopied(false));
    } catch {
      // navigator.clipboard can reject under non-secure contexts or when
      // the document lacks focus — surface a brief inline failure rather
      // than silently swallowing.
      setCopyError(true);
      scheduleReset(2000, () => setCopyError(false));
    }
  }

  return (
    <div
      class="flex items-center justify-between gap-4 pt-3 border-t border-hairline-2"
      data-testid="composer-footer"
    >
      <div class="flex items-center gap-4 font-mono text-caption">
        <span data-testid="composer-footer-refs" class="text-fg-tertiary">
          {stats().refs} {stats().refs === 1 ? "ref" : "refs"}
        </span>
        <span aria-hidden="true" class="text-fg-tertiary">
          ·
        </span>
        <span
          data-testid="composer-footer-tokens"
          data-budget-state={budgetState()}
          class={BUDGET_COLOR[budgetState()]}
        >
          {tokenLabel()}
          <Show when={budgetStatusText()}>
            {(text) => <span class="sr-only"> ({text()})</span>}
          </Show>
        </span>
      </div>
      <div class="flex items-center gap-4">
        <label class="flex items-center gap-1.5 font-mono text-caption text-fg-tertiary">
          <span class="sr-only">Wrapper format</span>
          <select
            data-testid="composer-wrapper-format"
            class="bg-transparent font-mono text-caption text-fg-tertiary hover:text-fg cursor-pointer outline-none"
            value={props.wrapperFormat}
            onChange={(e) => props.onWrapperFormatChange(e.currentTarget.value as WrapperFormat)}
          >
            <For each={WRAPPER_FORMATS}>
              {(fmt) => <option value={fmt}>{WRAPPER_FORMAT_LABELS[fmt]}</option>}
            </For>
          </select>
        </label>
        <button
          type="button"
          disabled={!canCopy()}
          onClick={handleCopy}
          data-testid="composer-copy-button"
          aria-live="polite"
          title={copyError() ? "Clipboard access denied — check browser permissions" : undefined}
          class="font-sans text-caption text-fg-tertiary hover:text-fg cursor-pointer underline decoration-hairline-1 underline-offset-2 disabled:opacity-40 disabled:cursor-not-allowed disabled:no-underline"
        >
          <Show when={!copied() && !copyError()} fallback={copied() ? "copied ✓" : "copy failed"}>
            copy prompt
          </Show>
        </button>
        <SaveStatus state={props.saveState} />
      </div>
    </div>
  );
}
