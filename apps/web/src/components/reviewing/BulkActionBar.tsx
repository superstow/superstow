import { Show } from "solid-js";
import { Portal } from "solid-js/web";
import { Button } from "@/components/primitives/Button";

type Props = {
  count: number;
  busy?: boolean;
  onDiscard: () => void;
  onClear: () => void;
};

/**
 * Floating action bar that surfaces when the user has multi-selected
 * proposals via shift+click. Bulk-accept is deliberately out of
 * scope per the reviewing spec — accepting requires per-proposal
 * judgement. Discard is the only safe bulk operation.
 */
export function BulkActionBar(props: Props) {
  return (
    <Show when={props.count > 0}>
      <Portal>
        <section
          class="fixed bottom-6 left-1/2 -translate-x-1/2 z-30 flex items-center gap-3 rounded-md border border-hairline-1 bg-surface px-4 py-2 shadow-lg"
          aria-label="Bulk actions"
          data-testid="bulk-action-bar"
        >
          <span class="font-sans text-caption text-fg-secondary">{props.count} selected</span>
          <Button variant="ghost" size="sm" disabled={props.busy} onClick={props.onClear}>
            Clear
          </Button>
          <Button variant="danger" size="sm" disabled={props.busy} onClick={props.onDiscard}>
            Discard
          </Button>
        </section>
      </Portal>
    </Show>
  );
}
