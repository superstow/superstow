import { createMemo, For, Show } from "solid-js";
import { type SaveState, SaveStatus } from "@/components/primitives/SaveStatus";
import {
  ToolbarCta,
  ToolbarSeg,
  ToolbarSegOpt,
  ToolbarSep,
  ToolbarSpacer,
  ToolbarStat,
} from "@/components/primitives/Toolbar";
import {
  type BudgetState,
  formatContextWindow,
  tokenBudgetState,
} from "@/lib/editor/token-estimate";
import { WRAPPER_FORMATS, type WrapperFormat } from "@/lib/editor/wrapper-format";

type Props = {
  wrapperFormat: WrapperFormat;
  onWrapperFormatChange: (format: WrapperFormat) => void;
  /** Token estimate of the assembled bundle (what Copy emits). */
  tokens: number;
  /** Context window for the budget readout; null/0 shows the count only. */
  contextWindow: number | null;
  tokenBudgetWarnAt: number;
  saveState: SaveState;
  /** Whether there's anything to copy (gates the CTA). */
  canCopy: boolean;
  onCopy: () => void;
  /** Re-open the right pane when it's collapsed. */
  infoOpen?: boolean;
  onShowDetails?: () => void;
};

// Achromatic until over the warn threshold, then the one reserved colour
// (--warn amber). The over-budget meter is the only colour on this surface.
const BUDGET_COLOR: Record<BudgetState, string> = {
  neutral: "text-fg-tertiary",
  warm: "text-warning",
  danger: "text-warning",
};

/**
 * The composing toolbar — floating, chrome-free, sticky to the top of the
 * canvas (mirrors the note editor's band). Swaps formatting tools for the
 * wrapper-format toggle, the live token/budget readout, the save status,
 * and the primary Copy CTA.
 */
export function ComposerToolbar(props: Props) {
  const budgetState = createMemo<BudgetState>(() =>
    tokenBudgetState(props.tokens, props.contextWindow, props.tokenBudgetWarnAt),
  );

  const pctLabel = createMemo(() => {
    const w = props.contextWindow;
    if (!w || w <= 0) return null;
    const pct = (props.tokens / w) * 100;
    // One decimal under 10%, whole numbers above — keeps small bundles
    // legible without a misleading "0%".
    const shown = pct < 10 ? pct.toFixed(1) : String(Math.round(pct));
    return `· ${shown}% of ${formatContextWindow(w)}`;
  });

  // Fill fraction for the meter bar (0–100, clamped). Null when no window set.
  const pctValue = createMemo(() => {
    const w = props.contextWindow;
    if (!w || w <= 0) return null;
    return Math.min(100, (props.tokens / w) * 100);
  });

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
      class="sticky top-0 z-[2] flex items-center gap-[3px] px-8 pt-4 pb-2 bg-transparent"
      data-testid="composer-toolbar"
    >
      <ToolbarSeg>
        <For each={WRAPPER_FORMATS}>
          {(fmt) => (
            <ToolbarSegOpt
              active={props.wrapperFormat === fmt}
              onClick={() => props.onWrapperFormatChange(fmt)}
              data-testid={`composer-format-${fmt}`}
            >
              {fmt}
            </ToolbarSegOpt>
          )}
        </For>
      </ToolbarSeg>

      <ToolbarSep />

      <ToolbarStat class={BUDGET_COLOR[budgetState()]}>
        <span class="i-iconoir-clock w-3 h-3" aria-hidden="true" />
        <span data-testid="composer-token-count" data-budget-state={budgetState()}>
          ~{props.tokens.toLocaleString()} tokens
          <Show when={budgetStatusText()}>
            {(text) => <span class="sr-only"> ({text()})</span>}
          </Show>
        </span>
      </ToolbarStat>
      <Show when={pctValue() != null}>
        {/* Budget meter: achromatic fill until over the warn threshold, then --warn. */}
        <span
          class="inline-block w-[56px] h-[3px] bg-[rgba(255,255,255,0.1)] overflow-hidden"
          aria-hidden="true"
          data-testid="composer-budget-meter"
          data-budget-state={budgetState()}
        >
          <span
            class={`block h-full ${budgetState() === "neutral" ? "bg-[rgba(255,255,255,0.45)]" : "bg-warning"}`}
            style={{ width: `${pctValue() ?? 0}%` }}
          />
        </span>
      </Show>
      <Show when={pctLabel()}>
        {(label) => <ToolbarStat class="text-fg-tertiary">{label()}</ToolbarStat>}
      </Show>

      <ToolbarSpacer />

      <ToolbarStat>
        <SaveStatus state={props.saveState} />
      </ToolbarStat>

      <Show when={props.infoOpen === false}>
        <button
          type="button"
          onClick={props.onShowDetails}
          aria-label="Show details"
          title="Show details"
          class="inline-flex p-[6px] rounded-sm text-fg-tertiary hover:text-fg hover:bg-[rgba(234,236,238,0.05)] transition-colors duration-fast ease-mondview focus-ring border-none bg-transparent"
        >
          <span aria-hidden="true" class="i-iconoir-sidebar-expand icon-sm" />
        </button>
      </Show>

      <ToolbarCta
        onClick={() => props.onCopy()}
        disabled={!props.canCopy}
        class={!props.canCopy ? "opacity-40 cursor-not-allowed" : ""}
        data-testid="composer-copy-cta"
      >
        <span class="i-iconoir-copy w-[13px] h-[13px]" aria-hidden="true" />
        Copy
      </ToolbarCta>
    </div>
  );
}
