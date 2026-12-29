import { type Accessor, createEffect, createSignal, on, untrack } from "solid-js";
import type { Bridge, Proposal } from "@/lib/api/types";
import { refreshBridgeDirectory, useBridgeDirectory } from "@/lib/bridges/directory";
import { onNotesListed } from "@/lib/notes/store";
import { realtime } from "@/lib/realtime";
import { transport } from "@/lib/transport";
import { createSharedQuery } from "@/lib/ui/shared-query";
// Any list may decline a proposal into a private folder: hold what it declines
// for the queue to tell the person.
import "./declined";

/**
 * The proposals waiting for review, as the server lists them (still sealed),
 * shared by everything that shows them: the badge counts them, the queue,
 * the review editor and a note's own panel each open what they show. One list
 * read serves every mounted reader, and one more follows each proposal that
 * arrives or resolves while anything is mounted. One more follows each time
 * the page is shown again: a tab in the background may have missed another
 * tab's accept or discard (its connection dropped, or the browser froze it),
 * and would otherwise keep counting what is gone until the next event.
 *
 * Erasing a note erases its proposals, and no event names them. So one more
 * read follows a notes list that lacks the note a proposal here is for.
 */
export const pendingProposals = createSharedQuery<ReadonlyArray<Proposal>>(
  () => transport.proposals.list("pending"),
  {
    watch: (query) => {
      const stopEvents = realtime.subscribeToEvents((event) => {
        if (
          event.type === "proposal.created" ||
          event.type === "proposal.resolved" ||
          event.type === "resync"
        ) {
          query.invalidate();
        }
      });
      const stopNotes = onNotesListed((notes) => {
        const targets = (query.value() ?? []).flatMap((p) => p.target_note_id ?? []);
        if (targets.length === 0) return;
        const listed = new Set(notes.map((n) => n.note_id));
        if (targets.some((id) => !listed.has(id))) query.invalidate();
      });
      const onVisible = () => {
        if (document.visibilityState === "visible") query.invalidate();
      };
      document.addEventListener("visibilitychange", onVisible);
      return () => {
        stopEvents();
        stopNotes();
        document.removeEventListener("visibilitychange", onVisible);
      };
    },
  },
);

export interface OpenedPending<R> {
  /** What `open` made of the latest list; undefined until the first. */
  readonly opened: Accessor<R | undefined>;
  /** Still waiting for the reads this component asked for on mount, or for
   *  their list to open. */
  readonly loading: Accessor<boolean>;
  /** Why this view has nothing to show: its own read of the list or of the
   *  bridges failed, and none has landed since. Otherwise the last list read's
   *  failure, if it failed (the view keeps what it shows). */
  readonly failure: Accessor<unknown>;
  /** The bridges are known to this view: a read of them it asked for landed. */
  readonly named: Accessor<boolean>;
}

/** A failed read that left no error behind (a reset in between). */
const READ_FAILED = new Error("The read failed.");

/**
 * The pending proposals as the calling component shows them: `open` picks
 * the ones it shows, opens them and names their bridges. Read on mount, then
 * opened again whenever the list or the bridges' names change.
 *
 * Nothing is opened until both reads this component asked for have landed:
 * not a list an older read left (the badge's), and never against a list of
 * bridges that did not load, where every bridge would look disconnected.
 * After a failed read, the next list that lands (on the next proposal event)
 * counts, and the bridges are read again with it.
 */
export function useOpenedPending<R>(
  open: (pending: ReadonlyArray<Proposal>, bridges: ReadonlyArray<Bridge>) => Promise<R>,
): OpenedPending<R> {
  // Fresh, as a surface that accepts and discards: never a read sent before
  // it opened, which may still hold one settled just now.
  const listRead = pendingProposals.use({ read: "fresh" });
  const directory = useBridgeDirectory();
  const [listOk, setListOk] = createSignal(false);
  const [namesOk, setNamesOk] = createSignal(false);
  createEffect(() => {
    if (listRead() === "landed") setListOk(true);
  });
  createEffect(() => {
    if (directory.mountRead() === "landed") setNamesOk(true);
  });
  createEffect(
    on(
      pendingProposals.value,
      (value) => {
        if (value === undefined) return;
        if (listRead() === "failed") setListOk(true);
        if (directory.mountRead() === "failed" && !namesOk()) {
          void refreshBridgeDirectory().then((landed) => {
            if (landed) setNamesOk(true);
          });
        }
      },
      { defer: true },
    ),
  );

  const [opened, setOpened] = createSignal<R | undefined>(undefined);
  // Lists can change faster than they open; only the newest may land.
  let latest = 0;
  createEffect(() => {
    if (!listOk() || !namesOk() || directory.state() !== "ready") return;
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

  const failure = (): unknown => {
    if (listRead() === "failed" && !listOk()) return pendingProposals.error() ?? READ_FAILED;
    if (directory.mountRead() === "failed" && !namesOk()) return directory.error() ?? READ_FAILED;
    return pendingProposals.error();
  };
  const loading = () =>
    listRead() === "reading" ||
    directory.mountRead() === "reading" ||
    (listOk() && namesOk() && pendingProposals.value() !== undefined && opened() === undefined);
  return { opened, loading, failure, named: namesOk };
}
