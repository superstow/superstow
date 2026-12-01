import type { Accessor } from "solid-js";
import { pendingProposals } from "./store";

/**
 * How many agent proposals wait for review, kept fresh while the calling
 * component is mounted: the length of the shared pending list. Null until the
 * first read lands, so a reader can tell "none waiting" from "not known yet".
 * A failed read keeps the count it had.
 */
export function usePendingCount(): Accessor<number | null> {
  pendingProposals.use();
  return () => pendingProposals.value()?.length ?? null;
}

/** Test seam: forget the shared state between suites. */
export function _resetPendingCountForTests(): void {
  pendingProposals.reset();
}
