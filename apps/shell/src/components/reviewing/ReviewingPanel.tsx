import { Key } from "@solid-primitives/keyed";
import {
  createEffect,
  createMemo,
  createResource,
  createSignal,
  For,
  Match,
  onCleanup,
  onMount,
  Show,
  Switch,
} from "solid-js";
import { createStore } from "solid-js/store";
import { Card } from "@/components/primitives/Card";
import { PageHeader } from "@/components/primitives/PageHeader";
import { createToastStack } from "@/components/primitives/Toast";
import { errorText, isConflict } from "@/lib/api/errors";
import type { NoteMetadata } from "@/lib/api/types";
import { refreshBillingSummary } from "@/lib/billing/use-billing-summary";
import {
  type BridgeDirectory,
  loadBridgeDirectory,
  useBridgeDirectory,
} from "@/lib/bridges/directory";
import { UNKNOWN_BRIDGE } from "@/lib/bridges/label";
import { useShortcutScope } from "@/lib/keyboard/registry";
import { LINKS_LEFT } from "@/lib/notes/move-note";
import { sharedWithPrivate } from "@/lib/notes/same-path";
import {
  createNotesStore,
  enableNotesOnClient,
  onNotesListed,
  refetchNotes,
} from "@/lib/notes/store";
import { declinedMessage, useDeclined } from "@/lib/proposals/declined";
import { undoLostSince } from "@/lib/proposals/key-moved";
import {
  applyFilters,
  type DecryptedProposal,
  landingTaken,
  projectProposals,
} from "@/lib/proposals/proposal-data";
import { pendingProposals, useOpenedPending } from "@/lib/proposals/store";
import { realtime } from "@/lib/realtime";
import { ApiErrorResponse, type LeftNote, transport } from "@/lib/transport";
import { heldLatest } from "@/lib/ui/held-latest";
import { BulkActionBar } from "./BulkActionBar";
import { ConflictDialog } from "./ConflictDialog";
import { EmptyQueue, FilterHidden } from "./EmptyQueue";
import { DEFAULT_FILTER_STATE, FilterBar } from "./FilterBar";
import { LandedOutsideCard } from "./LandedOutsideCard";
import { afterUndoMessage, leftNoteMessage, takeCarried, UNDO_TIMEOUT_MS } from "./left-note";
import { canAccept, ProposalCard } from "./ProposalCard";
import { filterBarOpen, reviewFilter, setFilterBarOpen, setReviewFilter } from "./review-filter";
import { SameNameCard } from "./SameNameCard";
import { ShortcutsPanel } from "./ShortcutsPanel";

type Props = {
  view?: "pending" | "history";
  onUnauthorized?: () => void;
  /**
   * Open a proposal in the editor review-mode route. Supplied by the route
   * (which owns navigation). When provided, "Open" navigates there; when
   * omitted, it falls back to the inline edit panel. The inline path is
   * retained until the queue refactor removes it.
   */
  onEditProposal?: (proposalId: string) => void;
};

type LoadError = "unauthorized" | "network";

type LoadResult = Awaited<ReturnType<typeof projectProposals>>;

/** An ended server session sends the person to sign in; anything else is a
 *  failed load. */
const loadErrorOf = (err: unknown): LoadError =>
  err instanceof ApiErrorResponse && err.code === "not_authenticated" ? "unauthorized" : "network";

/** A proposal by its note, as a person knows it: never by its id. */
function proposalName(item: Pick<DecryptedProposal, "proposal"> | undefined): string {
  const path = (item?.proposal.path ?? item?.proposal.moving?.name)?.trim();
  return path ? `"${path}"` : "a proposal";
}

/** How many resolved proposals the server returns for History: the most
 *  recently resolved of those it still keeps (30 days). Older ones are not
 *  listed, so cannot be undone from here. */
export const HISTORY_LIMIT = 200;

/** The resolved proposals History lists, opened and named. The bridges are
 *  read alongside; without them the list does not load. */
async function loadHistory(bridges: BridgeDirectory): Promise<LoadResult> {
  try {
    const [proposals, named] = await Promise.all([
      transport.proposals.list("resolved"),
      loadBridgeDirectory(),
    ]);
    if (!named) throw bridges.error() ?? new Error("The bridges did not load.");
    return await projectProposals(proposals, bridges.bridges());
  } catch (err) {
    throw loadErrorOf(err);
  }
}

/** Notes a bridge filed without review outside a trusted folder or on an old
 *  key, and notes this browser cannot open. Listing notes is also what demotes
 *  them (see the transport's level reconcile). */
async function loadLanded(): Promise<ReadonlyArray<NoteMetadata>> {
  return (await transport.notes.list()).filter(
    (n) => n.landed_outside_trusted || n.unreadable || n.kept_behind,
  );
}

export function ReviewingPanel(props: Props) {
  const view = createMemo(() => props.view ?? "pending");
  const isHistory = createMemo(() => view() === "history");
  const heading = createMemo(() => (isHistory() ? "History" : "Pending review"));
  const subtitle = createMemo(() =>
    isHistory()
      ? "Proposals accepted or discarded in the last 30 days, and new notes declined because their folder is private. A proposal goes sooner if its note is erased."
      : "Changes your agents proposed, waiting for you.",
  );

  onMount(() => {
    if (!transport.isUnlocked()) props.onUnauthorized?.();
  });

  // Followed, so what the cards say of a clash comes and goes with it.
  const notesStore = createNotesStore();
  onMount(enableNotesOnClient);
  const pathTaken = ({ proposal }: DecryptedProposal) =>
    landingTaken(proposal, proposal.path, notesStore.liveNotes()) !== null;

  // The view and the lock are read once: the route remounts the panel for the
  // other view, and the panel is only shown unlocked.
  const unlocked = transport.isUnlocked();
  // History reads the names with its list; the queue, through its own hold.
  const bridges = useBridgeDirectory({ read: "none" });
  // The queue is the shared pending list, opened here; it follows proposals as
  // they arrive and resolve. History is a read of its own, made once.
  const pending =
    !isHistory() && unlocked
      ? useOpenedPending((list, known) => projectProposals(list, known))
      : null;
  const [history, { refetch: refetchHistory, mutate: setHistory }] = createResource(
    () => (isHistory() && unlocked ? true : null),
    () => loadHistory(bridges),
  );
  // Reading an errored resource throws, which would take the page down. A failed
  // refetch keeps the list already shown; a failed first load leaves this
  // undefined, and the load error is shown (or, for an ended session, routed)
  // below instead.
  const heldHistory = heldLatest<LoadResult | undefined>(history, undefined);
  // Erasing a note erases its proposals, and the row of a new note's does not
  // name the note. So the server says which are left, and the other cards go;
  // those that stay are not loaded again, which would lose the reader's place.
  // A read that fails is owed until the next list of notes.
  if (isHistory() && unlocked) {
    let owed = false;
    onCleanup(
      onNotesListed((_, gone) => {
        owed ||= gone;
        if (!owed) return;
        owed = false;
        // The last load failed, so the cards shown are old: load them again.
        if (history.state === "errored") {
          void refetchHistory();
          return;
        }
        transport.proposals.list("resolved").then(
          (left) => {
            // Being read again: that read may be from before the note went.
            if (history.state !== "ready") {
              owed = true;
              return;
            }
            const ids = new Set(left.map((p) => p.proposal_id));
            setHistory((shown) => shown?.filter((item) => ids.has(item.proposal.proposal_id)));
          },
          () => {
            owed = true;
          },
        );
      }),
    );
  }
  const proposals = (): LoadResult | undefined => (pending ? pending.opened() : heldHistory());
  // Kept once reached: cards that go later do not mean the rest are all listed.
  const historyLimited = createMemo<boolean>(
    (was) => was || (isHistory() && (proposals()?.length ?? 0) >= HISTORY_LIMIT),
    false,
  );
  const loading = () => (pending ? pending.loading() : history.loading);
  /** Read the list again, and resolve once it has landed. */
  const reload = (): Promise<unknown> =>
    pending ? pendingProposals.refresh() : Promise.resolve(refetchHistory());
  const [landed, { refetch: refetchLanded }] = createResource(
    () => (!isHistory() && transport.isUnlocked() ? true : null),
    loadLanded,
  );

  // Per-proposal optimistic + busy flags. `createStore` gives O(1)
  // fine-grained reactivity — toggling one id doesn't invalidate other cards'
  // reads. `hidden` covers both optimistically-hidden cards (action in flight
  // or pending toast auto-dismiss) and undo-restored ones once the refetch
  // lands.
  const [hidden, setHidden] = createStore<Record<string, boolean>>({});
  const [busy, setBusy] = createStore<Record<string, boolean>>({});
  const [selected, setSelected] = createStore<Record<string, boolean>>({});
  // Where the person typed for a move to go instead. Held here, so that Accept by
  // key and a card made again after a reload both have it.
  const [destinations, setDestinations] = createStore<Record<string, string>>({});
  // Which moves can be accepted as they stand, as their cards found.
  const [movable, setMovable] = createStore<Record<string, boolean>>({});
  // The queue's filter outlives the page: see `review-filter`. History lists
  // everything resolved, newest first.
  const filter = () => (isHistory() ? DEFAULT_FILTER_STATE : reviewFilter());
  const [shortcutsOpen, setShortcutsOpen] = createSignal(false);
  // Select mode: a checkbox on each card, for selecting several without a
  // Shift key (a phone, a keyboard).
  const [selecting, setSelecting] = createSignal(false);
  // The card the keys act on, by id, and the place it had: where the focus
  // stays when that card goes.
  const [focused, setFocused] = createSignal<{ readonly id?: string; readonly index: number }>({
    index: 0,
  });
  // Single-active conflict dialog. v1 funnels conflicts one-at-a-time
  // through this dialog; bulk-conflict surfaces are out of scope.
  const [conflict, setConflict] = createSignal<{ proposalId: string } | null>(null);
  const toasts = createToastStack();
  /** Tell the person something they must read, until they close it. */
  const tellLeftMessage = (message: string) =>
    toasts.push({ message, tone: "warning", durationMs: Number.POSITIVE_INFINITY });
  const tellLinksLeft = () => toasts.push(LINKS_LEFT);
  /** Tell the person about a note a discard left, until they close it. */
  const tellLeft = (left: LeftNote | null) => {
    if (left) tellLeftMessage(leftNoteMessage(left));
  };
  /**
   * Say an accept or discard landed, with Undo for `undoMs` while it can be
   * undone. One that cannot says why instead, and so does one whose shared
   * key `sealKey` a disconnect or Re-secure, in any tab, moves on from while
   * the Undo shows.
   */
  function pushResolved(
    resolved: {
      readonly proposalId: string;
      readonly message: string;
      readonly cannotUndo: string | null;
      readonly sealKey: number | undefined;
    },
    undoMs: number = UNDO_TIMEOUT_MS,
  ): void {
    const { proposalId, message, sealKey } = resolved;
    const cannotUndo = resolved.cannotUndo ?? undoLostSince(sealKey);
    if (cannotUndo) {
      toasts.push({ message: `${message} ${cannotUndo}`, tone: "info", durationMs: 6_000 });
      return;
    }
    toasts.push({
      message,
      tone: "info",
      durationMs: undoMs,
      action: {
        label: "Undo",
        onAct: () => void undoAction(proposalId),
        lapsed: () => undoLostSince(sealKey),
      },
    });
  }
  // A new note an agent proposed into a private folder is declined unseen,
  // wherever the list was read; the queue names each one, and the bell lists
  // it as read.
  if (!isHistory()) {
    useDeclined((declined) => tellLeftMessage(declinedMessage(declined)), { inView: true });
  }
  // What the review editor left for this queue: a note a discard left, and the
  // accept or discard itself, with Undo for what is left of its window.
  onMount(() => {
    for (const notice of takeCarried()) {
      if (notice.kind === "left") tellLeftMessage(notice.message);
      else {
        // One whose window has passed is old news.
        const remaining = notice.undoUntil - Date.now();
        if (remaining > 0) {
          pushResolved(
            {
              proposalId: notice.proposalId,
              message: notice.message,
              cannotUndo: notice.cannotUndo ?? null,
              sealKey: notice.sealKey,
            },
            remaining,
          );
        }
      }
    }
  });

  // The pending store follows the proposals themselves. The landed notes are
  // read again when a proposal arrives or resolves (a bridge's auto-accepted
  // new note arrives as a resolved one), or when events were missed. History
  // is a static read and follows nothing.
  onMount(() => {
    if (isHistory()) return;
    const unsubscribe = realtime.subscribeToEvents((event) => {
      if (
        event.type === "resync" ||
        event.type === "proposal.created" ||
        event.type === "proposal.resolved"
      ) {
        void refetchLanded();
      }
    });
    onCleanup(unsubscribe);
  });

  /**
   * Run an optimistic action with a 10-second undo affordance.
   *
   * Timing note: the toast is pushed *after* the API resolves. On a
   * slow network the card hides for the duration of the request with
   * no toast visible — the undo window starts counting from server-ack
   * rather than user-click. Spec-wise this is slightly off (the user
   * arguably expects the timer to start when they click), but the
   * alternative (push-toast-then-rollback-on-error) introduces a
   * window where Undo can be clicked before the action has reached
   * the server, which needs careful cancellation. Revisit when
   * real-world latency makes the gap visible.
   */
  async function runActionWithUndo(
    proposalId: string,
    label: string,
    fn: () => Promise<unknown>,
    onSuccess?: () => void,
  ): Promise<void> {
    const item = itemById(proposalId);
    setBusy(proposalId, true);
    setHidden(proposalId, true);
    try {
      await fn();
      onSuccess?.();
      pushResolved({
        proposalId,
        message: label,
        cannotUndo: item ? transport.proposals.cannotUndo(item.proposal) : null,
        sealKey: item?.proposal.seal_key,
      });
    } catch (err) {
      setHidden(proposalId, false);
      // 409 conflicts route through the dedicated dialog so the user
      // can pick edit-first / discard / cancel against the changed
      // target note. No toast: the dialog carries the message.
      if (isConflict(err)) {
        setConflict({ proposalId });
        return;
      }
      const msg = errorText(err, "Action failed.");
      toasts.push({ message: msg, tone: "danger", durationMs: 4_000 });
    } finally {
      setBusy(proposalId, false);
    }
  }

  /** Keep or remove a note a bridge filed outside a trusted folder. */
  async function settleLanded(
    noteId: string,
    act: () => Promise<void>,
    done: string,
  ): Promise<void> {
    setBusy(noteId, true);
    try {
      await act();
      toasts.push({ message: done, tone: "info", durationMs: 4_000 });
      refetchNotes();
      await refetchLanded();
    } catch (err) {
      const msg = errorText(err, "Action failed.");
      toasts.push({ message: msg, tone: "danger", durationMs: 4_000 });
    } finally {
      setBusy(noteId, false);
    }
  }
  const onKeepLanded = (noteId: string) =>
    void settleLanded(noteId, () => transport.notes.keep(noteId), "Kept where it is.");
  // To the trash, so it can still be restored from there. One this page cannot
  // read may not show there: a note that did not open at all leaves every list.
  const onRemoveLanded = (note: NoteMetadata) =>
    void settleLanded(
      note.note_id,
      () => transport.notes.delete(note.note_id),
      note.unreadable && note.path === null ? "Removed." : "Moved to the trash.",
    );

  async function undoAction(proposalId: string): Promise<void> {
    setBusy(proposalId, true);
    try {
      const left = await transport.proposals.undo(proposalId, tellLinksLeft);
      if (left) tellLeftMessage(afterUndoMessage(left));
      // An undone move's note goes back. An undone new note's note goes, or
      // loses the origin its accept recorded. Refetch now so the drawer shows it
      // at once, without waiting for the event.
      refetchNotes();
      // An undone accept takes back what it stored. (An undone discard
      // stored nothing; it costs one spare request.)
      refreshBillingSummary();
      await reload();
      setHidden(proposalId, false);
    } catch (err) {
      const msg = errorText(err, "Undo failed.");
      toasts.push({ message: msg, tone: "danger", durationMs: 4_000 });
    } finally {
      setBusy(proposalId, false);
    }
  }

  /** A listed proposal by id. */
  const itemById = (proposalId: string) =>
    proposals()?.find((p) => p.proposal.proposal_id === proposalId);

  function onAccept(proposalId: string) {
    const item = itemById(proposalId);
    void runActionWithUndo(
      proposalId,
      "Accepted.",
      async () => {
        if (!item) throw new Error("Proposal not found — try refreshing.");
        if (!transport.isUnlocked()) throw new Error("Session expired — please sign in again.");
        // Accept as-is: the queue never showed the rail, so no frontmatter is
        // sent and the accept cannot regress frontmatter the reviewer was not
        // shown. New notes still take the proposal's own frontmatter; edits
        // leave the file's frontmatter alone.
        const to = item.proposal.move ? destinations[proposalId]?.trim() : undefined;
        await transport.proposals.accept(
          item,
          item.proposal.move
            ? { ...(to ? { path: to } : {}), onLinksLeft: tellLinksLeft }
            : undefined,
        );
      },
      () => {
        refetchNotes();
        refreshBillingSummary();
      },
    );
  }

  function onDiscard(proposalId: string) {
    void runActionWithUndo(proposalId, "Discarded.", async () =>
      tellLeft(await transport.proposals.dismiss(proposalId)),
    );
  }

  // Open takes the proposal to the review editor, where it can be read and
  // changed before accepting; an encrypted working copy persists the edits.
  // The route owns navigation and supplies the handler.
  function onOpen(proposalId: string) {
    props.onEditProposal?.(proposalId);
  }

  function onConflictEditFirst() {
    const current = conflict();
    if (!current) return;
    setConflict(null);
    // The editor merges the proposal onto the note as it is now.
    onOpen(current.proposalId);
  }

  function onConflictDiscard() {
    const current = conflict();
    if (!current) return;
    setConflict(null);
    onDiscard(current.proposalId);
  }

  function onConflictCancel() {
    setConflict(null);
  }

  const unhiddenItems = createMemo(() =>
    (proposals() ?? []).filter((item) => !hidden[item.proposal.proposal_id]),
  );
  const visibleItems = createMemo(() => applyFilters(unhiddenItems(), filter()));
  /** How many waiting proposals the filter keeps out of the list. */
  const hiddenByFilter = createMemo(() => unhiddenItems().length - visibleItems().length);

  // Sources for the filter bar: the bridges the listed proposals came from,
  // once each, by the label each was projected with.
  const filterSources = createMemo(() => {
    const items = proposals() ?? [];
    const seen = new Map<string, string>();
    for (const item of items) {
      if (!seen.has(item.proposal.pairing_id)) {
        seen.set(item.proposal.pairing_id, item.pairingLabel);
      }
    }
    return Array.from(seen.entries()).map(([id, label]) => ({ id, label }));
  });

  // A kept source filter for a bridge no longer listed has no chip to clear
  // it by, and would hide everything; drop it once the list has landed.
  createEffect(() => {
    if (isHistory() || proposals() === undefined) return;
    const current = reviewFilter();
    if (current.sources.size === 0) return;
    const listed = new Set(filterSources().map((source) => source.id));
    const kept = [...current.sources].filter((id) => listed.has(id));
    if (kept.length < current.sources.size) {
      setReviewFilter({ ...current, sources: new Set(kept) });
    }
  });

  // O(1) per-read once derived. Recomputes only when `selected` or the shown
  // cards change, not on every Card render. Used by JSX (BulkActionBar's
  // `count={...}`) + the Shift+D + Escape handlers. From the cards shown: one
  // that left the list is neither counted nor sent by a bulk action.
  const selectedIds = createMemo(() =>
    visibleItems().flatMap(({ proposal: { proposal_id: id } }) => (selected[id] ? [id] : [])),
  );

  // Set to true while a bulk action is in flight so the BulkActionBar
  // can disable its buttons. Distinct from per-proposal `busy[id]`
  // because the bar acts on the *whole* selection, not one card.
  const [bulkBusy, setBulkBusy] = createSignal(false);

  function clearSelection() {
    for (const id of Object.keys(selected)) setSelected(id, false);
  }

  function toggleSelected(proposalId: string) {
    setSelected(proposalId, (prev) => !prev);
  }

  /**
   * Bulk discard: hide all selected cards optimistically, fire the
   * dismiss calls in parallel, push one combined toast whose Undo
   * runs transport.proposals.undo for each. Errors per-id surface as
   * individual danger toasts after the parallel settles.
   */
  async function bulkDiscard(): Promise<void> {
    const ids = selectedIds();
    if (ids.length === 0) return;
    // Named and judged before they leave the list.
    const names = new Map(ids.map((id) => [id, proposalName(itemById(id))]));
    const sealKeys = new Map(ids.map((id) => [id, itemById(id)?.proposal.seal_key]));
    const blocked = new Set(
      ids.filter((id) => {
        const item = itemById(id);
        if (!item) return false;
        return (
          (transport.proposals.cannotUndo(item.proposal) ??
            undoLostSince(item.proposal.seal_key)) !== null
        );
      }),
    );
    clearSelection();
    setBulkBusy(true);
    for (const id of ids) {
      setBusy(id, true);
      setHidden(id, true);
    }
    const results = await Promise.allSettled(ids.map((id) => transport.proposals.dismiss(id)));
    const succeeded: string[] = [];
    results.forEach((r, idx) => {
      const id = ids[idx]!;
      setBusy(id, false);
      if (r.status === "fulfilled") {
        succeeded.push(id);
        tellLeft(r.value);
      } else {
        setHidden(id, false);
        toasts.push({
          message: `Couldn't discard ${names.get(id)}. ${errorText(r.reason, "")}`.trim(),
          tone: "danger",
          durationMs: 4_000,
        });
      }
    });
    setBulkBusy(false);
    if (succeeded.length === 0) return;
    // One sealed under a shared key that has moved on cannot be undone, so
    // Undo is offered for the rest only, and the toast names those it leaves.
    const undoable = succeeded.filter((id) => !blocked.has(id));
    // Only the ones Undo is offered for: one already named as stuck must not
    // take the Undo from the rest.
    const undoableKeys = undoable.map((id) => sealKeys.get(id));
    const stuck = succeeded.filter((id) => blocked.has(id));
    const why =
      stuck.length === 0
        ? ""
        : ` ${stuck.map((id) => names.get(id)).join(", ")} can't be undone: the shared key changed after ${stuck.length === 1 ? "it was" : "they were"} proposed.`;
    toasts.push({
      message: `Discarded ${succeeded.length}.${why}`,
      tone: "info",
      durationMs: undoable.length > 0 ? UNDO_TIMEOUT_MS : 6_000,
      ...(undoable.length > 0
        ? {
            action: {
              label: "Undo",
              onAct: () => void bulkUndo(undoable, names),
              // A key moved since: some would be refused, so none are offered.
              lapsed: () => undoableKeys.map(undoLostSince).find((why) => why !== null) ?? null,
            },
          }
        : {}),
    });
  }

  // Single source of truth for "which card is virtually focused": the visual
  // ring and the keys both read from this. A card that arrives above does not
  // move it to another proposal.
  const clampedFocusedIndex = createMemo(() => {
    const items = visibleItems();
    if (items.length === 0) return -1;
    const { id, index } = focused();
    const at = items.findIndex((item) => item.proposal.proposal_id === id);
    return at === -1 ? Math.max(0, Math.min(items.length - 1, index)) : at;
  });
  createEffect(() => {
    const index = clampedFocusedIndex();
    const id = visibleItems()[index]?.proposal.proposal_id;
    if (id !== undefined) setFocused({ id, index });
  });

  const focusedItem = () => visibleItems()[clampedFocusedIndex()] ?? null;

  // Per-li refs by proposal id, collected via a callback ref.
  const liRefs = new Map<string, HTMLLIElement>();

  /** Move the ring, and real DOM focus with it: without that, screen readers
   *  announce nothing on navigation. Only here, so that a change in the list
   *  never takes the focus from where the person has it. */
  function moveFocus(delta: 1 | -1) {
    const items = visibleItems();
    const index = Math.max(0, Math.min(items.length - 1, clampedFocusedIndex() + delta));
    const id = items[index]?.proposal.proposal_id;
    if (id === undefined) return;
    setFocused({ id, index });
    liRefs.get(id)?.focus();
  }

  // Register the shortcut scope unconditionally so the scope's
  // lifetime tracks the component's mount, not the value of
  // `isHistory()` at setup time. Each handler short-circuits when in
  // history view — the history surface's cards are read-only, j/k
  // navigation would be the only thing that could apply, and the
  // spec doesn't require it.
  useShortcutScope([
    {
      keys: "j",
      description: "Move focus down",
      repeats: true,
      group: "Navigation",
      handler: () => {
        if (isHistory()) return;
        moveFocus(1);
      },
    },
    {
      keys: "k",
      description: "Move focus up",
      repeats: true,
      group: "Navigation",
      handler: () => {
        if (isHistory()) return;
        moveFocus(-1);
      },
    },
    {
      keys: "a",
      description: "Accept focused proposal",
      group: "Actions",
      handler: () => {
        if (isHistory()) return;
        const item = focusedItem();
        if (!item) return;
        const id = item.proposal.proposal_id;
        if (!busy[id] && canAccept(item, movable[id], pathTaken(item))) onAccept(id);
      },
    },
    {
      keys: "e",
      description: "Open focused proposal",
      group: "Actions",
      handler: () => {
        if (isHistory()) return;
        const item = focusedItem();
        if (item && item.body !== null && !item.proposal.move) onOpen(item.proposal.proposal_id);
      },
    },
    {
      keys: "d",
      description: "Discard focused proposal",
      group: "Actions",
      handler: () => {
        if (isHistory()) return;
        const item = focusedItem();
        if (item) onDiscard(item.proposal.proposal_id);
      },
    },
    {
      keys: "Shift+D",
      description: "Discard selected (bulk)",
      group: "Actions",
      handler: () => {
        if (isHistory()) return;
        if (selectedIds().length > 0) void bulkDiscard();
      },
    },
    {
      keys: "/",
      description: "Toggle filter bar",
      group: "Surface",
      handler: () => {
        if (isHistory()) return;
        setFilterBarOpen((v) => !v);
      },
    },
    {
      keys: "?",
      description: "Toggle shortcuts panel",
      group: "Surface",
      handler: () => {
        if (isHistory()) return;
        setShortcutsOpen((v) => !v);
      },
    },
    {
      keys: "Escape",
      description: "Clear selection / close panels",
      group: "Surface",
      handler: () => {
        if (isHistory()) return;
        if (shortcutsOpen()) {
          setShortcutsOpen(false);
          return;
        }
        if (filterBarOpen()) {
          setFilterBarOpen(false);
          return;
        }
        if (selectedIds().length > 0) {
          clearSelection();
        }
      },
    },
  ]);

  async function bulkUndo(
    ids: ReadonlyArray<string>,
    names: ReadonlyMap<string, string>,
  ): Promise<void> {
    setBulkBusy(true);
    const results = await Promise.allSettled(ids.map((id) => transport.proposals.undo(id)));
    await reload();
    // Clear `hidden` regardless of outcome — a failed undo leaves the
    // proposal stuck server-side as discarded, but stranding the card
    // permanently hidden gives the user no recourse. Surfacing it with
    // a danger toast lets them retry (the queue refetch above already
    // reflects whichever entries the server kept).
    results.forEach((r, idx) => {
      const id = ids[idx]!;
      setHidden(id, false);
      if (r.status === "rejected") {
        toasts.push({
          message: `Couldn't restore ${names.get(id)}. ${errorText(r.reason, "")}`.trim(),
          tone: "danger",
          durationMs: 4_000,
        });
      }
    });
    setBulkBusy(false);
  }

  // `.latest` throws on an errored resource, and the queue below does not depend
  // on this list: failing to read it must not take the queue down with it.
  // Only once this page has the bridges: a note is named by the one that filed it.
  const landedItems = () => (landed.error || !pending?.named() ? [] : (landed.latest ?? []));
  /** Each note an agent filed at the path of a private note, with the notes there. One
   *  that waits for Keep or Remove above says that first. */
  const sameNames = createMemo(() => {
    if (isHistory() || !pending?.named()) return [];
    const waiting = new Set(landedItems().map((n) => n.note_id));
    return sharedWithPrivate(notesStore.liveNotes()).filter(
      ({ agents }) => !waiting.has(agents.note_id),
    );
  });
  /** The name of the bridge that filed a landed note, as it is now. */
  const filedBy = (note: NoteMetadata) => bridges.nameOf(note.origin?.pairing_id ?? "");

  const loadError = createMemo<LoadError | null>(() => {
    if (pending) {
      const err = pending.failure();
      return err === undefined ? null : loadErrorOf(err);
    }
    // Solid hands a thrown string back wrapped in an Error, as its message.
    const err = (history.error as Error | undefined)?.message;
    if (err === "unauthorized" || err === "network") return err;
    return null;
  });

  // The server session behind this tab ended (revoked or expired) while the
  // key is still in memory: send the person to sign in again.
  createEffect(() => {
    if (loadError() === "unauthorized") props.onUnauthorized?.();
  });

  return (
    <div class="mx-auto w-full max-w-3xl px-8 py-12 flex flex-col gap-8">
      <PageHeader
        eyebrow="Reviewing"
        title={heading()}
        description={subtitle()}
        actions={
          <Show
            when={!isHistory()}
            fallback={<HeaderLink href="/reviewing" icon="i-iconoir-arrow-left" label="Queue" />}
          >
            <HeaderToggle
              label="Filter"
              keys="/"
              icon="i-iconoir-filter"
              pressed={filterBarOpen()}
              onClick={() => setFilterBarOpen((v) => !v)}
            />
            <HeaderToggle
              label="Select"
              icon="i-iconoir-check-circle"
              pressed={selecting()}
              onClick={() => {
                // Leaving it lets go of what it selected.
                if (selecting()) clearSelection();
                setSelecting((on) => !on);
              }}
            />
            <HeaderToggle
              label="Shortcuts"
              keys="?"
              icon="i-iconoir-key-command"
              pressed={shortcutsOpen()}
              onClick={() => setShortcutsOpen((v) => !v)}
            />
            <HeaderLink href="/reviewing/history" icon="i-iconoir-archive" label="History" />
          </Show>
        }
      />
      <Show when={!isHistory()}>
        <FilterBar
          open={filterBarOpen()}
          sources={filterSources()}
          state={filter()}
          onChange={setReviewFilter}
        />
      </Show>

      <Show when={!isHistory() && landedItems().length > 0}>
        <ul class="flex flex-col gap-4 list-none pl-0" data-testid="landed-outside-queue">
          <For each={landedItems()}>
            {(note) => (
              <li class="list-none" data-item={note.note_id}>
                <LandedOutsideCard
                  note={note}
                  pairingLabel={filedBy(note) ?? UNKNOWN_BRIDGE}
                  bridgeUnknown={filedBy(note) === null}
                  busy={busy[note.note_id]}
                  onKeep={onKeepLanded}
                  onRemove={() => onRemoveLanded(note)}
                />
              </li>
            )}
          </For>
        </ul>
      </Show>

      <Show when={sameNames().length > 0}>
        <ul class="flex flex-col gap-4 list-none pl-0">
          <Key each={sameNames()} by={({ agents }) => agents.note_id}>
            {(pair) => (
              <li class="list-none" data-item={pair().agents.note_id}>
                <SameNameCard
                  agents={pair().agents}
                  mine={pair().mine}
                  pairingLabel={filedBy(pair().agents) ?? UNKNOWN_BRIDGE}
                  busy={busy[pair().agents.note_id]}
                  onRemove={() => onRemoveLanded(pair().agents)}
                />
              </li>
            )}
          </Key>
        </ul>
      </Show>

      <Switch>
        <Match when={loading()}>
          <p class="font-sans text-caption text-fg-tertiary">Loading…</p>
        </Match>

        <Match when={loadError() === "network" && proposals() === undefined}>
          <Card elevation="flat" tone="danger" padding="md">
            <h2 class="font-serif text-h3 text-fg">Couldn't load proposals.</h2>
            <p class="font-sans text-body text-fg-secondary mt-2">
              Check your connection and refresh the page.
            </p>
          </Card>
        </Match>

        <Match when={proposals() !== undefined}>
          <Show
            when={visibleItems().length > 0}
            fallback={
              <Switch>
                <Match when={!isHistory() && hiddenByFilter() > 0}>
                  <FilterHidden
                    count={hiddenByFilter()}
                    onClear={() => setReviewFilter(DEFAULT_FILTER_STATE)}
                  />
                </Match>
                {/* Not "nothing to review" while a landed note above waits. */}
                <Match when={isHistory() || landedItems().length + sameNames().length === 0}>
                  <EmptyQueue variant={view()} />
                </Match>
              </Switch>
            }
          >
            <ul class="flex flex-col gap-4 list-none pl-0" data-testid="proposal-queue">
              {/* By id, so a card, and a field being typed in, outlives the list
                  being read again. */}
              <Key each={visibleItems()} by={(item) => item.proposal.proposal_id}>
                {(item, index) => {
                  const id = item().proposal.proposal_id;
                  const isFocused = () => !isHistory() && index() === clampedFocusedIndex();
                  return (
                    <li
                      ref={(el) => {
                        liRefs.set(id, el);
                        onCleanup(() => liRefs.delete(id));
                      }}
                      tabindex={isHistory() ? undefined : -1}
                      data-item={id}
                      data-focused={isFocused() ? "true" : undefined}
                      data-selected={selected[id] ? "true" : undefined}
                      class="rounded-md focus:outline-none list-none"
                      classList={{
                        "ring-2 ring-accent-ink ring-offset-2 ring-offset-page list-none":
                          isFocused(),
                      }}
                    >
                      <ProposalCard
                        item={item()}
                        mode={isHistory() ? "readonly" : "actionable"}
                        onAccept={isHistory() ? undefined : onAccept}
                        onDiscard={isHistory() ? undefined : onDiscard}
                        onOpen={isHistory() ? undefined : onOpen}
                        onUndo={isHistory() ? (id) => void undoAction(id) : undefined}
                        destination={destinations[id]}
                        onDestination={setDestinations}
                        movable={movable[id]}
                        onMovable={setMovable}
                        onShiftSelect={isHistory() ? undefined : toggleSelected}
                        onToggleSelect={!isHistory() && selecting() ? toggleSelected : undefined}
                        selected={selected[id]}
                        pathTaken={!isHistory() && pathTaken(item())}
                        busy={busy[id]}
                      />
                    </li>
                  );
                }}
              </Key>
            </ul>
          </Show>
          <Show when={historyLimited()}>
            <p class="font-sans text-caption text-fg-tertiary" data-testid="history-limit">
              History shows the newest {HISTORY_LIMIT} proposals settled in the last 30 days. Older
              ones are not listed, so they cannot be undone from here.
            </p>
          </Show>
        </Match>
      </Switch>

      <ConflictDialog
        open={conflict() !== null}
        onEditFirst={onConflictEditFirst}
        onDiscard={onConflictDiscard}
        onCancel={onConflictCancel}
      />

      <Show when={!isHistory()}>
        <BulkActionBar
          count={selectedIds().length}
          busy={bulkBusy()}
          selecting={selecting()}
          onDiscard={() => void bulkDiscard()}
          onClear={clearSelection}
        />
        <ShortcutsPanel
          open={shortcutsOpen()}
          onClose={() => setShortcutsOpen(false)}
          tip="Shift-click cards, or press Select, to select several, then discard them together. Accepting is one at a time."
        />
      </Show>
    </div>
  );
}

const HEADER_CONTROL =
  "inline-flex items-center gap-1.5 font-sans text-[12px] px-2.5 py-1 rounded-md border-none bg-transparent text-fg-secondary hover:text-fg hover:bg-[rgba(234,236,238,0.05)] cursor-pointer no-underline focus-ring aria-pressed:bg-accent-soft aria-pressed:text-accent-ink";

/** A page control that shows or hides a panel, naming its key. */
function HeaderToggle(props: {
  label: string;
  keys?: string;
  icon: string;
  pressed: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      class={HEADER_CONTROL}
      aria-pressed={props.pressed}
      title={props.keys ? `${props.label} (${props.keys})` : undefined}
      onClick={() => props.onClick()}
    >
      <span aria-hidden="true" class={`${props.icon} icon-sm`} />
      {props.label}
    </button>
  );
}

/** A page control that goes to another reviewing page. A plain link: the
 *  router takes it over. */
function HeaderLink(props: { href: string; icon: string; label: string }) {
  return (
    <a href={props.href} class={HEADER_CONTROL}>
      <span aria-hidden="true" class={`${props.icon} icon-sm`} />
      {props.label}
    </a>
  );
}
