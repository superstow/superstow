import type { Accessor } from "solid-js";
import { transport } from "@/lib/transport";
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

/**
 * How many waiting proposals a change of the shared key (a disconnect, a
 * re-secure) would leave without Undo: a bridge's proposal sealed under the
 * key as it is now. Kept fresh while the calling component is mounted; 0 until
 * the list is read.
 */
export function useUndoLostOnKeyChange(): Accessor<number> {
  pendingProposals.use();
  return () =>
    (pendingProposals.value() ?? []).filter(
      (p) => p.seal_key && transport.proposals.cannotUndo(p) === null,
    ).length;
}

/** Test seam: forget the shared state between suites. */
export function _resetPendingCountForTests(): void {
  pendingProposals.reset();
}
