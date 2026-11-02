import { createMemo, createResource, onCleanup, onMount } from "solid-js";
import type { BillingSummary } from "@/lib/api/types";
import { transport } from "@/lib/transport";

/**
 * The account's plan and usage, or undefined while loading or on failure.
 *
 * Read through `.latest` and only once loaded, so neither the first load nor
 * a refetch suspends whatever boundary the caller sits under. Refreshed
 * whenever the tab becomes visible again, so usage catches up after a session
 * of writing, and paid time after a trip to the payment page, without polling.
 */
export function useBillingSummary(): () => BillingSummary | undefined {
  const [summary, { refetch }] = createResource(() => transport.billing.summary());
  onMount(() => {
    const onVisible = () => {
      if (document.visibilityState === "visible") void refetch();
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
