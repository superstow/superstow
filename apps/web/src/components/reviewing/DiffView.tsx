import { createMemo, For } from "solid-js";
import { diffLines } from "@/lib/diff/lcs";

type Props = {
  /** Current note body (left side of the diff). */
  before: string;
  /** Proposed body (right side of the diff). */
  after: string;
};

const LINE_CLASS = {
  equal: "text-fg-secondary",
  removed: "text-danger bg-danger-soft",
  added: "text-success bg-accent-soft",
} as const;

const LINE_PREFIX = {
  equal: " ",
  removed: "-",
  added: "+",
} as const;

/**
 * Inline line-level diff. Read-only — used by edit-first to preview
 * the proposed change against the current note state before the user
 * commits. Token-level (intra-line) diff is deliberately out of scope
 * for v1; a clean line-level view is usually enough to triage at a
 * glance and avoids the visual noise of mid-word highlights.
 */
export function DiffView(props: Props) {
  const ops = createMemo(() => diffLines(props.before, props.after));
  return (
    <pre
      class="font-mono text-caption leading-snug whitespace-pre-wrap rounded-md border border-hairline-3 bg-surface-raised p-3 overflow-x-auto"
      data-testid="diff-view"
    >
      <For each={ops()}>
        {(op) => (
          <div class={`px-2 ${LINE_CLASS[op.kind]}`} data-kind={op.kind}>
            <span class="select-none pr-2">{LINE_PREFIX[op.kind]}</span>
            <span>{op.line}</span>
          </div>
        )}
      </For>
    </pre>
  );
}
