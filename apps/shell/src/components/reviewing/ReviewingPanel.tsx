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
import { createToastStack, ToastStack } from "@/components/primitives/Toast";
import type { ConflictDetails, NoteMetadata, ProposalStatus } from "@/lib/api/types";
import { refreshBillingSummary } from "@/lib/billing/use-billing-summary";
import { useShortcutScope } from "@/lib/keyboard/registry";
import { refetchNotes } from "@/lib/notes/store";
import { realtime } from "@/lib/realtime";
import { ApiErrorResponse, type LeftNote, transport } from "@/lib/transport";
import { heldLatest } from "@/lib/ui/held-latest";
import { BulkActionBar } from "./BulkActionBar";
import { ConflictDialog } from "./ConflictDialog";
import { EmptyQueue } from "./EmptyQueue";
import { DEFAULT_FILTER_STATE, FilterBar, type FilterState } from "./FilterBar";
import { LandedOutsideCard } from "./LandedOutsideCard";
import { leftNoteMessage, takeCarried } from "./left-note";
import { ProposalCard } from "./ProposalCard";
import { applyFilters, projectProposals } from "./proposal-data";
import { ShortcutsPanel } from "./ShortcutsPanel";

/**
 * Shape check for a proposal id arriving over the realtime transport.
 * The wire format is server-defined (UUID-segment prefixed by `prop-`),
 * but until the prod parser exists we treat anything from the bus as
 * untrusted. The regex rejects prototype-tampering keys (`__proto__`,
 * `constructor`) and any non-conforming string.
 */
function isValidProposalId(id: unknown): id is string {
  return typeof id === "string" && /^prop-[a-z0-9-]+$/i.test(id);
}

function asConflictDetails(value: unknown): ConflictDetails | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  if (typeof v.current_head_op_id !== "string" || !Array.isArray(v.changed_paragraphs)) {
    return null;
  }
  // Validate each entry too — a malformed array slipping through here
  // would render `undefined` strings in the dialog. Server is the trust
  // boundary, but the cast above claims a fully-typed shape so we owe
  // the runtime check.
  for (const entry of v.changed_paragraphs) {
    if (!entry || typeof entry !== "object") return null;
    const e = entry as Record<string, unknown>;
    if (typeof e.paragraph_id !== "string" || typeof e.preview !== "string") return null;
  }
  return value as ConflictDetails;
}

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

/** Duration the user has to undo an action before it's committed. */
const UNDO_TIMEOUT_MS = 10_000;

/** How many resolved proposals the server returns for History: the most
 *  recently resolved. Older ones are not listed, so cannot be undone from here. */
export const HISTORY_LIMIT = 200;

async function loadProposals(args: {
  status: ProposalStatus | "pending" | "resolved";
}): Promise<LoadResult> {
  try {
    const [proposals, pairings] = await Promise.all([
      transport.proposals.list(args.status as "pending" | "resolved"),
      transport.pairings.list(),
    ]);
    return await projectProposals(proposals, pairings);
  } catch (err) {
    if (err instanceof ApiErrorResponse && err.code === "not_authenticated") {
      throw "unauthorized" satisfies LoadError;
    }
    throw "network" satisfies LoadError;
  }
}

/** Notes a bridge filed without review outside a trusted folder or on an old
 *  key, and notes this browser cannot open, with the label of the bridge that
 *  filed each. Listing
 *  notes is also what demotes them (see the transport's level reconcile). */
async function loadLanded(): Promise<
  ReadonlyArray<{ readonly note: NoteMetadata; readonly pairingLabel: string }>
> {
  const notes = (await transport.notes.list()).filter(
    (n) => n.landed_outside_trusted || n.unreadable || n.kept_behind,
  );
  if (notes.length === 0) return [];
  const labels = new Map(
    (await transport.pairings.list()).map((p) => [p.pairing_id, p.label] as const),
  );
  return notes.map((note) => ({
    note,
    pairingLabel: labels.get(note.origin?.pairing_id ?? "") ?? "Unknown client",
  }));
}

export function ReviewingPanel(props: Props) {
  const view = createMemo(() => props.view ?? "pending");
  const isHistory = createMemo(() => view() === "history");
  const heading = createMemo(() => (isHistory() ? "History" : "Pending review"));
  const subtitle = createMemo(() =>
    isHistory()
      ? "Proposals you've accepted, rejected, or dismissed."
      : "Changes your agents proposed, waiting for you.",
  );

  onMount(() => {
    if (!transport.isUnlocked()) props.onUnauthorized?.();
  });

  const [resource, { refetch }] = createResource(() => {
    if (!transport.isUnlocked()) return null;
    return { status: isHistory() ? "resolved" : "pending" } as const;
  }, loadProposals);
  // Reading an errored resource throws, which would take the page down. A failed
  // refetch keeps the queue already shown; a failed first load leaves this
  // undefined, and the load error is shown (or, for an ended session, routed)
  // below instead.
  const proposals = heldLatest<LoadResult | undefined>(resource, undefined);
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
  const [filter, setFilter] = createSignal<FilterState>(DEFAULT_FILTER_STATE);
  const [filterBarOpen, setFilterBarOpen] = createSignal(false);
  const [shortcutsOpen, setShortcutsOpen] = createSignal(false);
  const [focusedIndex, setFocusedIndex] = createSignal(0);
  // Single-active conflict dialog. v1 funnels conflicts one-at-a-time
  // through this dialog; bulk-conflict surfaces are out of scope.
  const [conflict, setConflict] = createSignal<{
    proposalId: string;
    details: ConflictDetails | null;
  } | null>(null);
  const toasts = createToastStack();
  /** Tell the person about a note a discard left, until they close it. */
  const tellLeft = (left: LeftNote | null) => {
    if (left) {
      toasts.push({
        message: leftNoteMessage(left),
        tone: "warning",
        durationMs: Number.POSITIVE_INFINITY,
      });
    }
  };
  onMount(() => {
    const carried = takeCarried();
    if (carried) {
      toasts.push({ message: carried, tone: "warning", durationMs: Number.POSITIVE_INFINITY });
    }
  });

  // Subscribe to realtime events for the lifetime of the surface.
  // History view doesn't subscribe — it's a static read of resolved
  // proposals; live mutations there aren't useful and would just churn
  // the resource. Dispatching by `event.type` keeps the handler
  // exhaustive against the WsEvent union; the `_exhaustive` const in
  // the default branch surfaces a missing case as a type error when
  // WsEvent gains a variant.
  onMount(() => {
    if (isHistory()) return;
    const unsubscribe = realtime.subscribeToEvents((event) => {
      switch (event.type) {
        // Events were missed while disconnected: the queue may be stale.
        case "resync":
        case "proposal.created":
          void refetchLanded();
          // A new pending proposal appeared (real backend on agent
          // submission, mock via undo or the dev affordance). Refetch
          // is honest, cheap, and survives whatever normalisation the
          // server applies. Splicing optimistically would risk drift.
          void refetch();
          break;
        case "proposal.resolved": {
          // A bridge's auto-accepted new note arrives as a resolved proposal.
          void refetchLanded();
          // Skip refetch for proposals we're already optimistically
          // hiding — our own action loop is the source of truth and a
          // refetch would race the undo toast. Other tabs / other
          // sources will not appear in `hidden`, so they refetch.
          //
          // Defensive: validate the id shape before using it as a
          // Solid store key. A wire-supplied `"__proto__"` or
          // `"constructor"` would otherwise resolve to a truthy
          // prototype lookup and bypass the refetch. Mock-only path
          // today (ids are crypto-UUIDs), but the prod WS transport
          // will land this same code path against untrusted frames.
          const id = event.proposal.proposal_id;
          if (!isValidProposalId(id)) {
            void refetch();
            break;
          }
          if (hidden[id]) break;
          void refetch();
          break;
        }
        case "note.updated":
        case "vault.changed":
          // Handled centrally by the notes store's own realtime subscription
          // (lib/notes/store.ts) — it reconciles the optimistic overlay on
          // remote note changes. No per-surface refetch needed here.
          break;
        case "bridge.connected":
        case "bridge.disconnected":
          // A bridge coming or going changes no proposal: the notices say so.
          break;
        default: {
          // Exhaustiveness guard — a new WsEvent variant will fail
          // type-checking here until a case is added above.
          const _exhaustive: never = event;
          void _exhaustive;
        }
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
    setBusy(proposalId, true);
    setHidden(proposalId, true);
    try {
      await fn();
      onSuccess?.();
      toasts.push({
        message: label,
        durationMs: UNDO_TIMEOUT_MS,
        tone: "info",
        action: { label: "Undo", onAct: () => void undoAction(proposalId) },
      });
    } catch (err) {
      setHidden(proposalId, false);
      // 409 conflicts route through the dedicated dialog so the user
      // can pick edit-first / discard / cancel against the changed
      // target paragraphs. No toast — the dialog carries the message.
      if (err instanceof ApiErrorResponse && err.code === "conflict") {
        setConflict({ proposalId, details: asConflictDetails(err.details) });
        return;
      }
      const msg =
        err instanceof ApiErrorResponse
          ? err.message
          : err instanceof Error
            ? err.message
            : "Action failed.";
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
      const msg =
        err instanceof ApiErrorResponse
          ? err.message
          : err instanceof Error
            ? err.message
            : "Action failed.";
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
      await transport.proposals.undo(proposalId);
      // An undone new note loses the origin its accept recorded. Refetch now
      // so the drawer shows it at once, without waiting for the event.
      refetchNotes();
      // An undone accept takes back what it stored. (An undone discard
      // stored nothing; it costs one spare request.)
      refreshBillingSummary();
      await refetch();
      setHidden(proposalId, false);
    } catch (err) {
      const msg =
        err instanceof ApiErrorResponse
          ? err.message
          : err instanceof Error
            ? err.message
            : "Undo failed.";
      toasts.push({ message: msg, tone: "danger", durationMs: 4_000 });
    } finally {
      setBusy(proposalId, false);
    }
  }

  function onAccept(proposalId: string) {
    const item = proposals()?.find((p) => p.proposal.proposal_id === proposalId);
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
        await transport.proposals.accept(item);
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

  const visibleItems = createMemo(() => {
    const unhidden = (proposals() ?? []).filter((item) => !hidden[item.proposal.proposal_id]);
    return applyFilters(unhidden, filter());
  });

  // Sources for the filter bar: dedupe by pairing_id across the
  // resource. The pairings list itself isn't exposed by the existing
  // load path (it's projected into pairingLabel), so we collect from
  // the visible items.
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

  // O(1) per-read once derived. Recomputes only when `selected`
  // mutates, not on every Card render. Used by JSX (BulkActionBar's
  // `count={...}`) + the Shift+D + Escape handlers.
  const selectedIds = createMemo(() => Object.keys(selected).filter((id) => selected[id]));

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
          message: `Couldn't discard ${id}.`,
          tone: "danger",
          durationMs: 4_000,
        });
      }
    });
    setBulkBusy(false);
    if (succeeded.length > 0) {
      toasts.push({
        message: `Discarded ${succeeded.length}.`,
        tone: "info",
        durationMs: UNDO_TIMEOUT_MS,
        action: {
          label: "Undo",
          onAct: () => void bulkUndo(succeeded),
        },
      });
    }
  }

  // Single source of truth for "which card is virtually focused."
  // Visual ring + handler dispatch + DOM-focus effect all read from
  // this so a stale focusedIndex (e.g. items shrank below it) can't
  // produce divergent UI.
  const clampedFocusedIndex = createMemo(() => {
    const items = visibleItems();
    if (items.length === 0) return -1;
    return Math.max(0, Math.min(items.length - 1, focusedIndex()));
  });

  function focusedItem() {
    const items = visibleItems();
    const idx = clampedFocusedIndex();
    if (idx < 0) return null;
    return items[idx] ?? null;
  }

  function moveFocus(delta: 1 | -1) {
    const items = visibleItems();
    if (items.length === 0) return;
    const next = clampedFocusedIndex() + delta;
    setFocusedIndex(Math.max(0, Math.min(items.length - 1, next)));
  }

  // Per-li refs keyed by index. Solid's For doesn't expose a
  // ref-by-index API; we collect them via a callback ref. Indexes are
  // stable across visibleItems mutations because For uses keyed
  // reconciliation by reference, so the array grows/shrinks at the
  // tail and the ref Map matches what the user sees.
  const liRefs = new Map<number, HTMLLIElement>();
  let userKeyboardFocused = false;

  // Move real DOM focus to the virtually-focused card whenever the
  // user navigates with j/k. Without this, screen readers announce
  // nothing on navigation — the ring is purely visual. We track
  // whether the user has used the keyboard to drive focus to avoid
  // stealing focus from the rest of the page on initial mount.
  createEffect(() => {
    const idx = clampedFocusedIndex();
    if (!userKeyboardFocused || idx < 0) return;
    const el = liRefs.get(idx);
    el?.focus();
  });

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
      group: "Navigation",
      handler: () => {
        if (isHistory()) return;
        userKeyboardFocused = true;
        moveFocus(1);
      },
    },
    {
      keys: "k",
      description: "Move focus up",
      group: "Navigation",
      handler: () => {
        if (isHistory()) return;
        userKeyboardFocused = true;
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
        if (item && item.body !== null) onAccept(item.proposal.proposal_id);
      },
    },
    {
      keys: "e",
      description: "Open focused proposal",
      group: "Actions",
      handler: () => {
        if (isHistory()) return;
        const item = focusedItem();
        if (item && item.body !== null) onOpen(item.proposal.proposal_id);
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

  async function bulkUndo(ids: ReadonlyArray<string>): Promise<void> {
    setBulkBusy(true);
    const results = await Promise.allSettled(ids.map((id) => transport.proposals.undo(id)));
    await refetch();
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
          message: `Couldn't restore ${id}.`,
          tone: "danger",
          durationMs: 4_000,
        });
      }
    });
    setBulkBusy(false);
  }

  // `.latest` throws on an errored resource, and the queue below does not depend
  // on this list: failing to read it must not take the queue down with it.
  const landedItems = () => (landed.error ? [] : (landed.latest ?? []));

  const loadError = createMemo<LoadError | null>(() => {
    // Solid hands a thrown string back wrapped in an Error, as its message.
    const err = (resource.error as Error | undefined)?.message;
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
      <PageHeader eyebrow="Reviewing" title={heading()} description={subtitle()} />
      <Show when={!isHistory()}>
        <FilterBar
          open={filterBarOpen()}
          sources={filterSources()}
          state={filter()}
          onChange={setFilter}
        />
      </Show>

      <Show when={!isHistory() && landedItems().length > 0}>
        <ul class="flex flex-col gap-4 list-none pl-0" data-testid="landed-outside-queue">
          <For each={landedItems()}>
            {(item) => (
              <li class="list-none">
                <LandedOutsideCard
                  note={item.note}
                  pairingLabel={item.pairingLabel}
                  busy={busy[item.note.note_id]}
                  onKeep={onKeepLanded}
                  onRemove={() => onRemoveLanded(item.note)}
                />
              </li>
            )}
          </For>
        </ul>
      </Show>

      <Switch>
        <Match when={resource.loading}>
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
              // Not "nothing to review" while a landed note above waits.
              <Show when={isHistory() || landedItems().length === 0}>
                <EmptyQueue variant={view()} />
              </Show>
            }
          >
            <ul class="flex flex-col gap-4 list-none pl-0" data-testid="proposal-queue">
              <For each={visibleItems()}>
                {(item, index) => {
                  const isFocused = () => !isHistory() && index() === clampedFocusedIndex();
                  return (
                    <li
                      ref={(el) => {
                        liRefs.set(index(), el);
                      }}
                      tabindex={isHistory() ? undefined : -1}
                      data-focused={isFocused() ? "true" : undefined}
                      data-selected={selected[item.proposal.proposal_id] ? "true" : undefined}
                      class="rounded-md focus:outline-none list-none"
                      classList={{
                        "ring-2 ring-accent-ink ring-offset-2 ring-offset-page list-none":
                          isFocused(),
                      }}
                    >
                      <ProposalCard
                        item={item}
                        mode={isHistory() ? "readonly" : "actionable"}
                        onAccept={isHistory() ? undefined : onAccept}
                        onDiscard={isHistory() ? undefined : onDiscard}
                        onOpen={isHistory() ? undefined : onOpen}
                        onUndo={isHistory() ? (id) => void undoAction(id) : undefined}
                        onShiftSelect={isHistory() ? undefined : toggleSelected}
                        selected={selected[item.proposal.proposal_id]}
                        busy={busy[item.proposal.proposal_id]}
                      />
                    </li>
                  );
                }}
              </For>
            </ul>
          </Show>
          <Show when={isHistory() && (proposals()?.length ?? 0) >= HISTORY_LIMIT}>
            <p class="font-sans text-caption text-fg-tertiary" data-testid="history-limit">
              History shows the newest {HISTORY_LIMIT} resolved proposals. Older ones are not
              listed, so they cannot be undone from here.
            </p>
          </Show>
        </Match>
      </Switch>

      <ToastStack toasts={toasts.toasts()} onDismiss={toasts.dismiss} />

      <ConflictDialog
        open={conflict() !== null}
        details={conflict()?.details ?? null}
        onEditFirst={onConflictEditFirst}
        onDiscard={onConflictDiscard}
        onCancel={onConflictCancel}
      />

      <Show when={!isHistory()}>
        <BulkActionBar
          count={selectedIds().length}
          busy={bulkBusy()}
          onDiscard={() => void bulkDiscard()}
          onClear={clearSelection}
        />
        <ShortcutsPanel open={shortcutsOpen()} onClose={() => setShortcutsOpen(false)} />
      </Show>
    </div>
  );
}
