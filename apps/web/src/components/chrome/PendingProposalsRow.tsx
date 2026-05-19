import { A } from "@solidjs/router";
import { createMemo, createResource, onCleanup, onMount, Show } from "solid-js";
import { api } from "@/lib/api/client";
import { subscribeToEvents } from "@/lib/api/realtime";
import type { Proposal } from "@/lib/api/types";

/**
 * Sidebar row that surfaces the pending-review count and a secondary
 * "conflicted" line when any pending proposal carries a blocking
 * hint (overlap or stale_read). Owns its own pending-proposals
 * resource and subscribes to the realtime bus so the count updates
 * the moment a proposal lands or resolves, without waiting for a
 * route change.
 *
 * Hidden entirely when the queue is clear — the sidebar is meant to
 * stay calm; a permanent "0 pending" row would just add noise.
 */

/**
 * A pending proposal is "conflicted" for sidebar purposes when it
 * carries a hint that blocks a clean accept. `refs_deleted` is a
 * softer warning — surfaced inline on the card but not counted here.
 */
function isConflicted(p: Proposal): boolean {
  const hints = p.hints;
  if (!hints) return false;
  for (const h of hints) {
    if (h.kind === "overlap" || h.kind === "stale_read") return true;
  }
  return false;
}

export function PendingProposalsRow() {
  const [proposals, { refetch }] = createResource(() =>
    api.proposals.list("pending").catch((err) => {
      // Swallow so a transient API failure doesn't pop a noisy
      // sidebar error — the row just stays hidden when the queue
      // is unknown. Surface to the dev console so the failure
      // isn't completely invisible during debugging.
      console.warn("[mondview] pending proposals list failed", err);
      return [] as Proposal[];
    }),
  );

  onMount(() => {
    const unsubscribe = subscribeToEvents((event) => {
      if (event.type === "proposal.created" || event.type === "proposal.resolved") {
        void refetch();
      }
    });
    onCleanup(unsubscribe);
  });

  // Memoised so multiple JSX reads (Show + span) share one computation.
  // pendingCount is O(1) but consistency with conflictedCount keeps the
  // pattern uniform; conflictedCount is O(n) and matters.
  const pendingCount = createMemo(() => proposals()?.length ?? 0);
  const conflictedCount = createMemo(() => (proposals() ?? []).filter(isConflicted).length);

  // Stable aria-live container: the live region exists for the full
  // lifetime of the sidebar so subsequent count changes are announced
  // by screen readers. Mounting a live region with content already
  // populated is unreliable across SRs — keep the wrapper persistent
  // and toggle the inner content via Show.
  return (
    <div aria-live="polite">
      <Show when={pendingCount() > 0}>
        <div class="px-2 py-2 border-b border-hairline-2" data-testid="pending-proposals-row">
          <A
            href="/reviewing"
            class="flex flex-col gap-0.5 px-2 py-1.5 rounded-sm hover:bg-surface-raised focus-ring transition-colors duration-fast ease-mondview"
          >
            <span class="font-sans text-caption text-fg">
              <span data-testid="pending-count" class="font-medium">
                {pendingCount()}
              </span>{" "}
              to review
            </span>
            <Show when={conflictedCount() > 0}>
              <span class="font-sans text-caption text-fg-tertiary">
                <span data-testid="conflicted-count">{conflictedCount()}</span> conflicted
              </span>
            </Show>
          </A>
        </div>
      </Show>
    </div>
  );
}
