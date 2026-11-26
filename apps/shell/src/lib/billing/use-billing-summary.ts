import { createMemo, createResource, createSignal, onCleanup, onMount } from "solid-js";
import type { BillingSummary } from "@/lib/api/types";
import { transport } from "@/lib/transport";

/**
 * Bumped when usage may have changed. Every mounted summary watches it, so one
 * bump refreshes the explorer footer, the note's access line and the agent
 * access card together.
 */
const [generation, setGeneration] = createSignal(0);
let bumpQueued = false;

/**
 * The request for the current generation while it is in flight, shared by
 * every summary that asks for it. Dropped once it settles, so a summary
 * mounted later asks afresh rather than reading an old answer.
 */
let inflight: { readonly generation: number; readonly summary: Promise<BillingSummary> } | null =
  null;

function summaryFor(gen: number): Promise<BillingSummary> {
  if (inflight?.generation === gen) return inflight.summary;
  // Async, so a transport that throws gives a failed load rather than an
  // exception thrown out of whatever bumped the generation.
  const summary = (async () => transport.billing.summary())();
  const entry = { generation: gen, summary };
  inflight = entry;
  const settle = () => {
    if (inflight === entry) inflight = null;
  };
  summary.then(settle, settle);
  return summary;
}

/**
 * Ask for the account summary again, once. Call it at the end of a write that
 * changes what is stored (an import, an accept or its undo, emptying the
 * trash). Calls in the same tick collapse into one request, however many
 * summaries are mounted.
 */
export function refreshBillingSummary(): void {
  if (bumpQueued) return;
  bumpQueued = true;
  queueMicrotask(() => {
    bumpQueued = false;
    setGeneration((n) => n + 1);
  });
}

/** Forget a request in flight, so the next account never reads this one's. */
export function resetBillingSummary(): void {
  inflight = null;
}

/**
 * The account's plan and usage, or undefined while loading or on failure.
 *
 * Read through `.latest` and only once loaded, so neither the first load nor
 * a refetch suspends whatever boundary the caller sits under. Refreshed after
 * a write that changes usage (`refreshBillingSummary`) and whenever the tab
 * becomes visible again, so usage catches up after a session of editing, and
 * paid time after a trip to the payment page, without polling.
 */
export function useBillingSummary(): () => BillingSummary | undefined {
  const [summary] = createResource(generation, summaryFor);
  onMount(() => {
    const onVisible = () => {
      if (document.visibilityState === "visible") refreshBillingSummary();
    };
    document.addEventListener("visibilitychange", onVisible);
    onCleanup(() => document.removeEventListener("visibilitychange", onVisible));
  });
  return createMemo(() => {
    // Only touch the value once it exists: before the first load, reading
    // it would suspend, and after a failure it would throw.
    if (summary.state !== "ready" && summary.state !== "refreshing") return undefined;
    return summary.latest;
  });
}
