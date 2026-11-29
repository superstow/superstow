import { type Accessor, createSignal, onCleanup, onMount } from "solid-js";
import { realtime } from "@/lib/realtime";
import { transport } from "@/lib/transport";

/**
 * How many agent proposals wait for review, shared by everything that shows
 * it. One list fetch serves every reader, refreshed when a proposal arrives
 * or resolves; the realtime subscription lives while anything reads it.
 * Null until the first fetch lands, so a reader can tell "none waiting" from
 * "not known yet".
 */
const [count, setCount] = createSignal<number | null>(null);
let readers = 0;
let unsubscribe: (() => void) | null = null;
let inFlight: Promise<void> | null = null;
let again = false;

/**
 * Fetch the count. A request made while one is running is not folded into it:
 * that list may predate the event behind the new request, so it runs again
 * once the first lands.
 */
function refresh(): void {
  if (inFlight) {
    again = true;
    return;
  }
  inFlight = transport.proposals
    .list("pending")
    .then((list) => {
      setCount(list.length);
    })
    .catch(() => {
      // Not fatal: the count stays as it was (or unknown) until the next event.
    })
    .finally(() => {
      inFlight = null;
      if (again) {
        again = false;
        refresh();
      }
    });
}

/**
 * The pending count, kept fresh while the calling component is mounted. Null
 * until it has loaded.
 */
export function usePendingCount(): Accessor<number | null> {
  onMount(() => {
    readers += 1;
    if (readers === 1) {
      refresh();
      unsubscribe = realtime.subscribeToEvents((event) => {
        if (
          event.type === "proposal.created" ||
          event.type === "proposal.resolved" ||
          event.type === "resync"
        ) {
          refresh();
        }
      });
    }
    onCleanup(() => {
      readers -= 1;
      if (readers === 0) {
        unsubscribe?.();
        unsubscribe = null;
      }
    });
  });
  return count;
}

/** Test seam: forget the shared state between suites. */
export function _resetPendingCountForTests(): void {
  unsubscribe?.();
  unsubscribe = null;
  readers = 0;
  inFlight = null;
  again = false;
  setCount(null);
}
