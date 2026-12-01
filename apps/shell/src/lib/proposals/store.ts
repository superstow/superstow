import { type Accessor, createEffect, createSignal, untrack } from "solid-js";
import type { Bridge, Proposal } from "@/lib/api/types";
import { useBridgeDirectory } from "@/lib/bridges/directory";
import { realtime } from "@/lib/realtime";
import { transport } from "@/lib/transport";
import { createSharedQuery } from "@/lib/ui/shared-query";

/**
 * The proposals waiting for review, as the server lists them (still sealed),
 * shared by everything that shows them: the badge counts them, the queue,
 * the review editor and a note's own panel each open what they show. One list
 * read serves every mounted reader, and one more follows each proposal that
 * arrives or resolves while anything is mounted.
 */
export const pendingProposals = createSharedQuery<ReadonlyArray<Proposal>>(
  () => transport.proposals.list("pending"),
  {
    watch: (query) =>
      realtime.subscribeToEvents((event) => {
        if (
          event.type === "proposal.created" ||
          event.type === "proposal.resolved" ||
          event.type === "resync"
        ) {
          query.invalidate();
        }
      }),
  },
);

export interface OpenedPending<R> {
  /** What `open` made of the latest list; undefined until the first. */
  readonly opened: Accessor<R | undefined>;
  /** Still waiting for the reads this component asked for on mount, or for
   *  their list to open. False once a first read failed with nothing held. */
  readonly loading: Accessor<boolean>;
}

/**
 * The pending proposals as the calling component shows them: `open` picks
 * the ones it shows, opens them and names their bridges. Read on mount, then
 * opened again whenever the list or the bridges' names change. Nothing is
 * opened until both reads this component asked for have landed, so it never
 * shows a list older than its own mount.
 */
export function useOpenedPending<R>(
  open: (pending: ReadonlyArray<Proposal>, bridges: ReadonlyArray<Bridge>) => Promise<R>,
): OpenedPending<R> {
  // Fresh, as a surface that accepts and discards: never a read sent before
  // it opened, which may still hold one settled just now.
  const listed = pendingProposals.use({ read: "fresh" });
  const directory = useBridgeDirectory();
  const [opened, setOpened] = createSignal<R | undefined>(undefined);
  // Lists can change faster than they open; only the newest may land.
  let latest = 0;
  createEffect(() => {
    if (!listed() || !directory.settled()) return;
    const pending = pendingProposals.value();
    if (pending === undefined) return;
    const bridges = directory.bridges();
    const at = ++latest;
    untrack(() => open(pending, bridges)).then(
      (result) => {
        if (at === latest) setOpened(() => result);
      },
      (err: unknown) => console.warn("[superstow] pending proposals could not be opened", err),
    );
  });
  const loading = () =>
    !listed() ||
    !directory.settled() ||
    (pendingProposals.value() !== undefined && opened() === undefined);
  return { opened, loading };
}
