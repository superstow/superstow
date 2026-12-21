import { onCleanup } from "solid-js";
import { type DeclinedProposal, transport } from "@/lib/transport";

/**
 * Proposals this browser declined because they would put a new note into a
 * private folder. The agent is never told the folder is there, but the person
 * is: whatever lists the queue may decline one (a note's page does too), so
 * what nobody was shown yet is held until the queue shows it.
 */

let held: DeclinedProposal[] = [];
const shows = new Set<(declined: ReadonlyArray<DeclinedProposal>) => void>();

transport.proposals.onDeclined((declined) => {
  if (shows.size === 0) held = [...held, ...declined];
  else for (const show of shows) show(declined);
});

/** What the person is told, naming each note. */
export function declinedMessage(declined: ReadonlyArray<DeclinedProposal>): string {
  const n = declined.length;
  const paths = declined.map((d) => d.path).join(", ");
  return n === 1
    ? `Declined 1 proposal into a private folder: ${paths}`
    : `Declined ${n} proposals into private folders: ${paths}`;
}

/** Show declines as they happen while the caller is mounted, starting with
 *  any held since the last one was. */
export function useDeclined(show: (declined: ReadonlyArray<DeclinedProposal>) => void): void {
  const waiting = held;
  held = [];
  if (waiting.length > 0) show(waiting);
  shows.add(show);
  onCleanup(() => shows.delete(show));
}

/** Test seam: forget declines nobody was shown. */
export function _resetDeclinedForTests(): void {
  held = [];
}
