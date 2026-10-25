import { A } from "@solidjs/router";
import { createMemo, createSignal, onCleanup, onMount, Show } from "solid-js";
import { Badge } from "@/components/primitives/Badge";
import type { Proposal } from "@/lib/api/types";
import { realtime } from "@/lib/realtime";
import { transport } from "@/lib/transport";

/**
 * Sidebar row that surfaces the pending-review count and a secondary
 * "conflicted" line when any pending proposal carries a blocking
 * hint (stale_read). Owns its own pending-proposals
 * resource and subscribes to the realtime bus so the count updates
 * the moment a proposal lands or resolves, without waiting for a
 * route change.
 *
 * Hidden entirely when the queue is clear — the sidebar is meant to
 * stay thoughtful; a permanent "0 pending" row would just add noise.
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
    if (h.kind === "stale_read") return true;
  }
  return false;
}

export function PendingProposalsRow() {
  // `mounted` mirrors the `hydrated` pattern in Sidebar: false on both
  // server and client's initial synchronous render, flipped in onMount.
  // This ensures server and client emit the same empty DOM structure
  // during hydration. Without this gate, the inner <Show when={count > 0}>
  // emits <!--$--><!--/--> on the client but the server renders an empty
  // <div> with no boundary marker, causing a key-cascade mismatch that
  // crashes the entire sidebar hydration.
  const [mounted, setMounted] = createSignal(false);
  const [proposals, setProposals] = createSignal<ReadonlyArray<Proposal>>([]);

  async function fetchProposals() {
    try {
      setProposals(await transport.proposals.list("pending"));
    } catch (err) {
      console.warn("[remstow] pending proposals list failed", err);
    }
  }

  onMount(() => {
    setMounted(true);
    void fetchProposals();
    const unsubscribe = realtime.subscribeToEvents((event) => {
      if (
        event.type === "proposal.created" ||
        event.type === "proposal.resolved" ||
        event.type === "resync"
      ) {
        void fetchProposals();
      }
    });
    onCleanup(unsubscribe);
  });

  // Memoised so multiple JSX reads (Show + span) share one computation.
  // pendingCount is O(1) but consistency with conflictedCount keeps the
  // pattern uniform; conflictedCount is O(n) and matters.
  const pendingCount = createMemo(() => proposals().length);
  const conflictedCount = createMemo(() => proposals().filter(isConflicted).length);

  return (
    <Show when={mounted()}>
      {/* aria-live wrapper is inside the mounted gate — it only exists
          client-side, avoiding the server/client DOM structure divergence. */}
      <div aria-live="polite">
        <Show when={pendingCount() > 0}>
          <div class="px-3 py-2 border-b border-hairline-2" data-testid="pending-proposals-row">
            <A
              href="/reviewing"
              class="flex items-center justify-between gap-2 px-2 py-1.5 rounded-sm hover-surface focus-ring no-underline"
            >
              <span class="flex items-center gap-2 min-w-0">
                <span class="i-iconoir-drawer icon-sm text-fg-tertiary" aria-hidden="true" />
                <span class="font-sans text-caption text-fg truncate">To review</span>
              </span>
              <span class="flex items-center gap-1.5 shrink-0">
                <Badge tone="accent">
                  <span data-testid="pending-count">{pendingCount()}</span>
                </Badge>
                <Show when={conflictedCount() > 0}>
                  <Badge tone="warning">
                    <span data-testid="conflicted-count">{conflictedCount()}</span>
                  </Badge>
                </Show>
              </span>
            </A>
          </div>
        </Show>
      </div>
    </Show>
  );
}
