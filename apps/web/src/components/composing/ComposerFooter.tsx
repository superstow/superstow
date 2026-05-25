import type { Node } from "prosemirror-model";
import { createMemo, For, onMount, Show } from "solid-js";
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
  /** The active wrapper format; drives how the action row wraps each ref. */
  wrapperFormat: WrapperFormat;
  /** Called when the user picks a different wrapper format. */
  onWrapperFormatChange: (format: WrapperFormat) => void;
  /** Exposes a focus-the-select handler so the ⌘F shortcut can jump here. */
  registerFocusFormat?: (fn: () => void) => void;
};

const BUDGET_COLOR: Record<BudgetState, string> = {
  neutral: "text-fg-tertiary",
  warm: "text-accent",
  danger: "text-danger",
};

/**
 * Footer metadata strip under the composer editor: ref count, token
 * budget readout, the wrapper-format select, and the save state. The
 * copy/preview/export actions live in the separate action row below.
 */
export function ComposerFooter(props: Props) {
  const stats = createMemo(() => computeDocStats(props.doc));
  let formatSelect: HTMLSelectElement | undefined;

  onMount(() => {
    props.registerFocusFormat?.(() => formatSelect?.focus());
  });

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
        <label class="flex items-center gap-1.5">
          <span class="sr-only">Wrapper format</span>
          <select
            ref={formatSelect}
            data-testid="composer-wrapper-format"
            class="bg-surface-2 border border-hairline-2 rounded-sm px-2 h-7 font-mono text-caption text-fg cursor-pointer outline-none focus-ring transition-colors duration-fast ease-mondview hover:border-hairline-1"
            value={props.wrapperFormat}
            onChange={(e) => props.onWrapperFormatChange(e.currentTarget.value as WrapperFormat)}
          >
            <For each={WRAPPER_FORMATS}>
              {(fmt) => <option value={fmt}>{WRAPPER_FORMAT_LABELS[fmt]}</option>}
            </For>
          </select>
        </label>
        <SaveStatus state={props.saveState} />
      </div>
    </div>
  );
}
