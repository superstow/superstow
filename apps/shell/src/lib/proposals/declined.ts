import { onCleanup } from "solid-js";
import { declinedText } from "@/lib/notices/notices";
import { type DeclinedProposal, transport } from "@/lib/transport";

/**
 * Proposals this browser declined because they would put a new note into a
 * private folder. The agent is never told the folder is there, but the person
 * is: whatever lists the queue may decline one, on any page, so this listens
 * from the start (the session imports it), hands each decline to whatever
 * shows them (the notices, the queue), and holds what nobody was shown yet
 * until something does.
 */

/** Shows declines. `seen`: something else on the page put them in front of
 *  the person as they came, so they are not news to hold as unread. */
type Show = (declined: ReadonlyArray<DeclinedProposal>, seen: boolean) => void;

let held: DeclinedProposal[] = [];
/** Each listener, and whether it puts each decline in front of the person. */
const shows = new Map<Show, boolean>();

transport.proposals.onDeclined((declined) => {
  if (shows.size === 0) {
    held = [...held, ...declined];
    return;
  }
  const seen = [...shows.values()].some(Boolean);
  for (const show of [...shows.keys()]) show(declined, seen);
});

/** What the person is told, naming each note. */
export function declinedMessage(declined: ReadonlyArray<DeclinedProposal>): string {
  return declinedText(declined.map((d) => d.path));
}

/** Show declines as they happen until the returned stop is called, starting
 *  with any held since the last one was shown. `inView`: this listener puts
 *  each one in front of the person (the queue's message), so the others are
 *  told they were seen. */
export function listenDeclined(
  show: Show,
  options: { readonly inView?: boolean } = {},
): () => void {
  const inView = options.inView ?? false;
  const waiting = held;
  held = [];
  if (waiting.length > 0) show(waiting, inView);
  shows.set(show, inView);
  return () => shows.delete(show);
}

/** `listenDeclined` while the calling component is mounted. */
export function useDeclined(show: Show, options: { readonly inView?: boolean } = {}): void {
  onCleanup(listenDeclined(show, options));
}

/** Forget declines nobody was shown: the session ended. */
export function forgetDeclined(): void {
  held = [];
}
