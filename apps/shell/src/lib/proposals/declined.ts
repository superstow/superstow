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

let held: DeclinedProposal[] = [];
const shows = new Set<(declined: ReadonlyArray<DeclinedProposal>) => void>();

transport.proposals.onDeclined((declined) => {
  if (shows.size === 0) held = [...held, ...declined];
  else for (const show of shows) show(declined);
});

/** What the person is told, naming each note. */
export function declinedMessage(declined: ReadonlyArray<DeclinedProposal>): string {
  return declinedText(declined.map((d) => d.path));
}

/** Show declines as they happen until the returned stop is called, starting
 *  with any held since the last one was shown. */
export function listenDeclined(
  show: (declined: ReadonlyArray<DeclinedProposal>) => void,
): () => void {
  const waiting = held;
  held = [];
  if (waiting.length > 0) show(waiting);
  shows.add(show);
  return () => shows.delete(show);
}

/** `listenDeclined` while the calling component is mounted. */
export function useDeclined(show: (declined: ReadonlyArray<DeclinedProposal>) => void): void {
  onCleanup(listenDeclined(show));
}

/** Forget declines nobody was shown: the session ended. */
export function forgetDeclined(): void {
  held = [];
}
