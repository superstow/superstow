import type { Accessor } from "solid-js";
import type { BillingSummary } from "@/lib/api/types";
import { transport } from "@/lib/transport";
import { createSharedQuery } from "@/lib/ui/shared-query";

/**
 * The account's plan and usage, shared by every mounted reader: the explorer
 * footer, the note's access line, the agent access card and the plan card.
 * One request serves them all. It is asked again after a write that changes
 * usage (`refreshBillingSummary`) and whenever the tab becomes visible again,
 * so usage catches up after a session of editing, and paid time after a trip
 * to the payment page, without polling.
 */
const summary = createSharedQuery<BillingSummary>(() => transport.billing.summary(), {
  watch: (query) => {
    const onVisible = () => {
      if (document.visibilityState === "visible") query.invalidate();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  },
});

/**
 * Ask for the account summary again, once. Call it at the end of a write that
 * changes what is stored (an import, an accept or its undo, emptying the
 * trash). Calls in the same tick collapse into one request, however many
 * summaries are mounted.
 */
export function refreshBillingSummary(): void {
  summary.invalidate();
}

/** Forget the summary and a request in flight, so the next account never
 *  reads this one's. */
export function resetBillingSummary(): void {
  summary.reset();
}

/** No summary is held, and the last request for one failed. */
export const billingSummaryUnavailable: Accessor<boolean> = () =>
  summary.value() === undefined && summary.error() !== undefined;

/**
 * The account's plan and usage, or undefined while loading or after a failed
 * request; with `keepLast`, the last summary that landed, through later
 * failures. Asked for when the calling component mounts, sharing a request
 * already out. Never suspends: it is a plain signal, not a resource.
 */
export function useBillingSummary(
  opts: { readonly keepLast?: boolean } = {},
): Accessor<BillingSummary | undefined> {
  summary.use();
  return opts.keepLast
    ? summary.value
    : () => (summary.error() !== undefined ? undefined : summary.value());
}
