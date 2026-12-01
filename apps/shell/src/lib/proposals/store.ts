import type { Proposal } from "@/lib/api/types";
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
