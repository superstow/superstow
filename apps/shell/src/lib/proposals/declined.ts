import { onCleanup } from "solid-js";
import type { WsEvent } from "@/lib/api/types";
import { declinedText } from "@/lib/notices/notices";
import { type Delivery, realtime } from "@/lib/realtime";
import { type DeclinedProposal, transport } from "@/lib/transport";

/**
 * Proposals this browser declined because they would put a new note into a
 * private folder. The agent is never told the folder is there, but the person
 * is: whatever lists the queue may decline one, on any page, so this listens
 * from the start (the session imports it), hands each decline to whatever
 * shows them (the notices, the queue), and holds what nobody was shown yet
 * until something does.
 *
 * Another tab or device may decline it first, and then this tab's lists never
 * see it waiting. While anything shows declines, this hears each proposal
 * resolved as rejected (only a decline rejects: the person's Discard
 * dismisses) and reads History for its path, so every tab tells the same.
 */

/** Shows declines. `seen`: something else on the page put them in front of
 *  the person as they came, so they are not news to hold as unread. */
type Show = (declined: ReadonlyArray<DeclinedProposal>, seen: boolean) => void;

let held: DeclinedProposal[] = [];
/** Each listener, and whether it puts each decline in front of the person. */
const shows = new Map<Show, boolean>();
/** The declines already handed out or held, by proposal id: one heard both
 *  from this tab's list and from the event stream is told once. */
const told = new Set<string>();

function tell(declined: ReadonlyArray<DeclinedProposal>): void {
  const fresh = declined.filter((d) => !told.has(d.proposalId));
  if (fresh.length === 0) return;
  for (const d of fresh) told.add(d.proposalId);
  if (shows.size === 0) {
    held = [...held, ...fresh];
    return;
  }
  const seen = [...shows.values()].some(Boolean);
  for (const show of [...shows.keys()]) show(fresh, seen);
}

transport.proposals.onDeclined(tell);

/** Rejections heard and not yet read, read together. */
const heard = new Set<string>();
let reading = false;

async function readHeard(): Promise<void> {
  // Let the events of one burst gather, and this tab's own decline say so first.
  await Promise.resolve();
  const ids = new Set(heard);
  heard.clear();
  reading = false;
  if (ids.size === 0 || !transport.isUnlocked()) return;
  let rows: Awaited<ReturnType<typeof transport.proposals.list>>;
  try {
    rows = await transport.proposals.list("resolved");
  } catch {
    // History did not load: the queue's own list still tells it, if it sees it.
    return;
  }
  tell(
    rows
      .filter((p) => ids.has(p.proposal_id) && p.status === "rejected" && p.target_note_id === null)
      .map((p) => ({ proposalId: p.proposal_id, path: p.path ?? "", bridgeId: p.pairing_id })),
  );
}

function hear(event: WsEvent, delivery: Delivery): void {
  if (delivery.history || event.type !== "proposal.resolved") return;
  const { proposal } = event;
  if (proposal?.status !== "rejected" || told.has(proposal.proposal_id)) return;
  heard.add(proposal.proposal_id);
  if (reading) return;
  reading = true;
  void readHeard();
}

let stopHearing: (() => void) | null = null;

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
  stopHearing ??= realtime.subscribeToEvents(hear);
  return () => {
    shows.delete(show);
    if (shows.size === 0 && stopHearing) {
      stopHearing();
      stopHearing = null;
    }
  };
}

/** `listenDeclined` while the calling component is mounted. */
export function useDeclined(show: Show, options: { readonly inView?: boolean } = {}): void {
  onCleanup(listenDeclined(show, options));
}

/** Forget declines nobody was shown: the session ended. */
export function forgetDeclined(): void {
  held = [];
  told.clear();
  heard.clear();
}
