import { Show } from "solid-js";
import { Button } from "@/components/primitives/Button";
import { Card } from "@/components/primitives/Card";

type Props = {
  variant?: "pending" | "history";
};

export function EmptyQueue(props: Props) {
  const isHistory = props.variant === "history";
  return (
    <Card elevation="flat" padding="lg" data-testid="empty-queue">
      <div class="flex flex-col items-center text-center gap-4 py-6">
        <span
          aria-hidden="true"
          class={`${isHistory ? "i-iconoir-archive" : "i-iconoir-drawer"} w-10 h-10 text-fg-tertiary`}
        />
        <span class="eyebrow-label">{isHistory ? "History" : "All clear"}</span>
        <p class="font-sans text-body text-fg-secondary max-w-md">
          {isHistory
            ? "Nothing here now. A proposal stays here for 30 days after it's accepted or discarded, or until its note is erased."
            : "No proposals waiting on you. When an agent proposes a write, it'll appear here for review."}
        </p>
        <Show when={!isHistory}>
          {/* A plain link: the router takes it over, and the card needs none. */}
          <a href="/reviewing/history" class="font-sans text-caption text-accent-ink focus-ring">
            See what you have reviewed
          </a>
        </Show>
      </div>
    </Card>
  );
}

/**
 * The queue when its filter hides every waiting proposal. The filter outlives
 * the page, so this names how many it hides rather than saying all clear.
 */
export function FilterHidden(props: { count: number; onClear: () => void }) {
  return (
    <Card elevation="flat" padding="lg" data-testid="filter-hidden">
      <div class="flex flex-col items-center text-center gap-4 py-6">
        <span aria-hidden="true" class="i-iconoir-filter w-10 h-10 text-fg-tertiary" />
        <p class="font-sans text-body text-fg-secondary max-w-md">
          {props.count === 1
            ? "1 proposal hidden by your filter"
            : `${props.count} proposals hidden by your filter`}
        </p>
        <Button variant="secondary" size="sm" onClick={props.onClear}>
          Clear filter
        </Button>
      </div>
    </Card>
  );
}
