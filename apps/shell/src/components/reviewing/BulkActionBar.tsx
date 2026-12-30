import { Show } from "solid-js";
import { Portal } from "solid-js/web";
import { Button } from "@/components/primitives/Button";

type Props = {
  count: number;
  busy?: boolean;
  /** Select mode is on: each card has a checkbox, and no Shift is needed. */
  selecting?: boolean;
  onDiscard: () => void;
  onClear: () => void;
};

/**
 * Floating action bar that surfaces when the user has multi-selected
 * proposals, by shift+click or with the queue's Select checkboxes. Bulk-accept is deliberately out of
 * scope per the reviewing spec — accepting requires per-proposal
 * judgement. Discard is the only safe bulk operation.
 */
export function BulkActionBar(props: Props) {
  return (
    <Show when={props.count > 0}>
      <Portal>
        {/* Above any toast's room, so a toast never covers Discard. */}
        <section
          style={{ bottom: "calc(1.5rem + var(--toast-room, 0px))" }}
          class="fixed left-1/2 -translate-x-1/2 z-toast flex items-center gap-3 rounded-full border border-hairline-1 bg-surface-raised pl-5 pr-2 py-2 shadow-popover"
          aria-label="Bulk actions"
          data-testid="bulk-action-bar"
        >
          <span class="font-sans text-caption text-fg">
            <span class="font-medium text-fg">{props.count}</span>
            <span class="text-fg-secondary"> selected</span>
          </span>
          <span class="font-sans text-caption text-fg-tertiary max-md:hidden">
            {props.selecting ? "Tick more cards to select them" : "Shift-click to select more"}
          </span>
          <Button variant="secondary" size="sm" disabled={props.busy} onClick={props.onClear}>
            Clear
          </Button>
          <Button variant="danger" size="sm" disabled={props.busy} onClick={props.onDiscard}>
            <span class="i-iconoir-trash icon-sm" aria-hidden="true" />
            Discard
          </Button>
        </section>
      </Portal>
    </Show>
  );
}
