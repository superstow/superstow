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
import { Button } from "@/components/primitives/Button";
import { Card } from "@/components/primitives/Card";
import { PageHeader } from "@/components/primitives/PageHeader";
import { createToastStack, ToastStack } from "@/components/primitives/Toast";
import type { ConflictDetails, ProposalStatus } from "@/lib/api/types";
import { useShortcutScope } from "@/lib/keyboard/registry";
import { createTypeRegistry } from "@/lib/notes/registry";
import { refetchNotes } from "@/lib/notes/store";
import { IS_DESKTOP } from "@/lib/platform";
import { realtime } from "@/lib/realtime";
import { ApiErrorResponse, transport } from "@/lib/transport";
import { BulkActionBar } from "./BulkActionBar";
import { ConflictDialog } from "./ConflictDialog";
import { EmptyQueue } from "./EmptyQueue";
import { DEFAULT_FILTER_STATE, FilterBar, type FilterState } from "./FilterBar";
import { ProposalCard } from "./ProposalCard";
import type { SimilarNote } from "./ProposalHint";
import { applyFilters, attachSchema, projectProposals } from "./proposal-data";
import { QuickView } from "./QuickView";
import { ShortcutsPanel } from "./ShortcutsPanel";
import { SideBySide } from "./SideBySide";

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
   * (which owns navigation). When provided, "Edit first" navigates there; when
   * omitted, it falls back to the inline edit panel. The inline path is
   * retained until the queue refactor removes it.
   */
  onEditProposal?: (proposalId: string) => void;
  /**
   * Open the editor in merge mode: fold the proposal into an existing note.
   * Supplied by the route (owns navigation). When omitted, the side-by-side
   * "Merge into it" option is hidden.
   */
  onMergeProposal?: (proposalId: string, existingNoteId: string) => void;
};

type LoadError = "unauthorized" | "network";
type LoadResult = Awaited<ReturnType<typeof projectProposals>>;

/** Duration the user has to undo an action before it's committed. */
const UNDO_TIMEOUT_MS = 10_000;

/** The manual pull exists because the desktop polls the relay. The web hears
 *  about new proposals from the server as they land, so it has nothing to
 *  pull. Folded at build time. */
const HAS_RELAY_PULL = IS_DESKTOP;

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

export function ReviewingPanel(props: Props) {
  const view = createMemo(() => props.view ?? "pending");
  const isHistory = createMemo(() => view() === "history");
  const heading = createMemo(() => (isHistory() ? "History" : "Pending review"));
  const subtitle = createMemo(() =>
    isHistory()
      ? "Proposals you've accepted, rejected, or dismissed."
      : "Proposals from paired MCP clients waiting on your review.",
  );

  onMount(() => {
    if (!transport.isUnlocked()) props.onUnauthorized?.();
  });

  const [resource, { refetch }] = createResource(() => {
    if (!transport.isUnlocked()) return null;
    return { status: isHistory() ? "resolved" : "pending" } as const;
  }, loadProposals);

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
  // The proposal currently open in the read-only quick-view peek (null = none).
  const [peekingId, setPeekingId] = createSignal<string | null>(null);
  // The (proposal, similar-note) pair open in the side-by-side overlap view.
  const [sideBySide, setSideBySide] = createSignal<{
    proposalId: string;
    similar: SimilarNote;
  } | null>(null);
  // Single-active conflict dialog. v1 funnels conflicts one-at-a-time
  // through this dialog; bulk-conflict surfaces are out of scope.
  const [conflict, setConflict] = createSignal<{
    proposalId: string;
    details: ConflictDetails | null;
  } | null>(null);
  const toasts = createToastStack();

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
        case "proposal.created":
          // A new pending proposal appeared (real backend on agent
          // submission, mock via undo or the dev affordance). Refetch
          // is honest, cheap, and survives whatever normalisation the
          // server applies. Splicing optimistically would risk drift.
          void refetch();
          break;
        case "proposal.resolved": {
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
          // Handled centrally by the notes store's own realtime subscription
          // (lib/notes/store.ts) — it reconciles the optimistic overlay on
          // remote note changes. No per-surface refetch needed here.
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

  async function undoAction(proposalId: string): Promise<void> {
    setBusy(proposalId, true);
    try {
      await transport.proposals.undo(proposalId);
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
    const item = resource()?.find((p) => p.proposal.proposal_id === proposalId);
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
      refetchNotes,
    );
  }

  function onDiscard(proposalId: string) {
    void runActionWithUndo(proposalId, "Discarded.", () => transport.proposals.dismiss(proposalId));
  }

  // Edit first opens the proposal in the editor review-mode route, where an
  // encrypted working copy persists the edits. The route owns navigation and
  // supplies the handler.
  function onEditFirst(proposalId: string) {
    props.onEditProposal?.(proposalId);
  }

  // Quick view: a read-only peek over the queue. Accept/discard/edit from the
  // peek close it first (returning the user to the queue), then act.
  function onView(proposalId: string) {
    setPeekingId(proposalId);
  }
  function onPeekAccept(proposalId: string) {
    setPeekingId(null);
    onAccept(proposalId);
  }
  function onPeekDiscard(proposalId: string) {
    setPeekingId(null);
    onDiscard(proposalId);
  }
  function onPeekEditFirst(proposalId: string) {
    setPeekingId(null);
    onEditFirst(proposalId);
  }

  // Side-by-side overlap resolution. Opening it also closes the peek if one was
  // the entry point.
  function onOpenSideBySide(proposalId: string, similar: SimilarNote) {
    setPeekingId(null);
    setSideBySide({ proposalId, similar });
  }
  function onSbsKeepBoth(proposalId: string) {
    setSideBySide(null);
    onAccept(proposalId); // accept as-is, a parallel note
  }
  function onSbsDiscard(proposalId: string) {
    setSideBySide(null);
    onDiscard(proposalId);
  }
  function onSbsMerge(proposalId: string, existingId: string) {
    setSideBySide(null);
    props.onMergeProposal?.(proposalId, existingId);
  }

  /**
   * Supersede: accept the new note, set its `supersedes` to the existing note,
   * and mark the existing note superseded. Multiple writes that the undo toast
   * can't cleanly reverse, so this runs without undo (the op-log/History is the
   * audit trail).
   *
   * Two-phase so partial failure is honest: phase 1 is the accept (which rolls
   * its own note back on failure — restore the card). Once accepted, phase 2's
   * metadata writes must NOT restore the card (the proposal is gone server-side)
   * — we reconcile via refetch and tell the user the supersede didn't finish.
   * `updateMetadata` replaces frontmatter wholesale, so both writes read the
   * current frontmatter (one `list()`) and merge.
   */
  async function onSbsSupersede(proposalId: string, existingId: string) {
    const item = visibleItems().find((p) => p.proposal.proposal_id === proposalId);
    setSideBySide(null);
    if (!item || !transport.isUnlocked()) {
      toasts.push({
        message: "Couldn't supersede — try again.",
        tone: "danger",
        durationMs: 4_000,
      });
      return;
    }
    setBusy(proposalId, true);
    setHidden(proposalId, true);

    // Phase 1: accept the new note. transport.proposals.accept purges its own
    // note on failure, so restoring the card here is safe.
    let newId: string;
    try {
      newId = await transport.proposals.accept(item);
    } catch (err) {
      setHidden(proposalId, false);
      setBusy(proposalId, false);
      const msg = err instanceof ApiErrorResponse ? err.message : "Couldn't accept the proposal.";
      toasts.push({ message: msg, tone: "danger", durationMs: 4_000 });
      return;
    }

    // Phase 2: link the supersede. The proposal is accepted; never restore the
    // card from here — let the refetch reconcile.
    try {
      const all = await transport.notes.list();
      const newNote = all.find((n) => n.note_id === newId);
      const existing = all.find((n) => n.note_id === existingId);
      await transport.notes.updateMetadata(newId, {
        frontmatter: { ...(newNote?.frontmatter ?? {}), supersedes: existingId },
      });
      if (existing) {
        await transport.notes.updateMetadata(existingId, {
          frontmatter: { ...existing.frontmatter, status: "superseded" },
        });
        toasts.push({
          message: "Accepted, superseding the existing note.",
          tone: "info",
          durationMs: 4_000,
        });
      } else {
        toasts.push({
          message: "Accepted. The existing note wasn't found to mark superseded.",
          tone: "info",
          durationMs: 5_000,
        });
      }
    } catch {
      toasts.push({
        message: "Accepted, but couldn't finish superseding the existing note.",
        tone: "danger",
        durationMs: 5_000,
      });
    } finally {
      refetchNotes();
      setBusy(proposalId, false);
    }
  }

  function onConflictEditFirst() {
    const current = conflict();
    if (!current) return;
    setConflict(null);
    onEditFirst(current.proposalId);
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

  // Resolve client-side schema status here (not in the resource fetcher) so it
  // recomputes reactively as the note-type registry loads — avoids a transient
  // unknown-type false positive on user-defined types.
  const registry = createTypeRegistry();
  const visibleItems = createMemo(() => {
    const items = attachSchema(resource() ?? [], {
      schemaFor: registry.schemaFor,
      refTargets: registry.refTargets,
    });
    const unhidden = items.filter((item) => !hidden[item.proposal.proposal_id]);
    return applyFilters(unhidden, filter());
  });

  // The peeked proposal resolved against the live visible queue, with its
  // position + neighbours for the peek's prev/next. Returns null once the
  // peeked proposal leaves the queue (e.g. accepted in another tab), which
  // unmounts the overlay.
  const peeked = createMemo(() => {
    const id = peekingId();
    if (id === null) return null;
    const items = visibleItems();
    const index = items.findIndex((p) => p.proposal.proposal_id === id);
    const item = index === -1 ? undefined : items[index];
    if (!item) return null;
    return {
      item,
      index,
      total: items.length,
      prevId: items[index - 1]?.proposal.proposal_id ?? null,
      nextId: items[index + 1]?.proposal.proposal_id ?? null,
    };
  });

  // The side-by-side target resolved against the live queue (null once the
  // proposal leaves, unmounting the overlay).
  const sbs = createMemo(() => {
    const open = sideBySide();
    if (open === null) return null;
    const item = visibleItems().find((p) => p.proposal.proposal_id === open.proposalId);
    if (!item) return null;
    return { item, similar: open.similar };
  });

  // Sources for the filter bar: dedupe by pairing_id across the
  // resource. The pairings list itself isn't exposed by the existing
  // load path (it's projected into pairingLabel), so we collect from
  // the visible items.
  const filterSources = createMemo(() => {
    const items = resource() ?? [];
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
      keys: "v",
      description: "Quick view focused proposal",
      group: "Actions",
      handler: () => {
        if (isHistory()) return;
        const item = focusedItem();
        if (item) onView(item.proposal.proposal_id);
      },
    },
    {
      keys: "e",
      description: "Edit first on focused proposal",
      group: "Actions",
      handler: () => {
        if (isHistory()) return;
        const item = focusedItem();
        if (item) onEditFirst(item.proposal.proposal_id);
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

  /* ── manual pull ───────────────────────────────────────────────────────────
   *
   * The desktop is not pushed to. It polls the relay on a timer, so a proposal
   * an agent wrote a moment ago can sit on the relay until the next tick --
   * which is exactly when the reviewer is watching for it. This forces the
   * pull the timer would have done later, then refreshes the queue.
   */
  const [pulling, setPulling] = createSignal(false);

  async function pullNow(): Promise<void> {
    if (pulling()) return;
    setPulling(true);
    try {
      const result = (await transport.relay.pull()) as { ingested?: number } | undefined;
      const ingested = typeof result?.ingested === "number" ? result.ingested : 0;
      await refetch();
      toasts.push({
        message:
          ingested > 0
            ? `Pulled ${ingested} proposal${ingested === 1 ? "" : "s"}.`
            : "Nothing new on the relay.",
        tone: "info",
        durationMs: 3_000,
      });
    } catch (err) {
      // A relay that is not configured is the ordinary case for a local-only
      // vault, and is not an error worth a red toast.
      const message =
        err instanceof ApiErrorResponse && /not enabled/i.test(err.message)
          ? "No relay is set up for this vault."
          : "Couldn't reach the relay.";
      toasts.push({ message, tone: "danger", durationMs: 4_000 });
    } finally {
      setPulling(false);
    }
  }

  const loadError = createMemo<LoadError | null>(() => {
    const err = resource.error as unknown;
    if (err === "unauthorized" || err === "network") return err;
    return null;
  });

  return (
    <div class="mx-auto w-full max-w-3xl px-8 py-12 flex flex-col gap-8">
      <PageHeader eyebrow="Reviewing" title={heading()} description={subtitle()} />
      <Show when={!isHistory()}>
        <Show when={HAS_RELAY_PULL}>
          <div class="flex items-center justify-end -mt-4">
            <Button
              variant="ghost"
              size="sm"
              disabled={pulling()}
              onClick={() => void pullNow()}
              data-testid="pull-notes"
              title="Fetch anything agents have proposed since the last sync"
            >
              <span
                aria-hidden="true"
                class="i-iconoir-refresh-double icon-sm mr-1.5"
                classList={{ "animate-spin": pulling() }}
              />
              {pulling() ? "Pulling…" : "Pull notes"}
            </Button>
          </div>
        </Show>
        <FilterBar
          open={filterBarOpen()}
          sources={filterSources()}
          state={filter()}
          onChange={setFilter}
        />
      </Show>

      <Switch>
        <Match when={resource.loading}>
          <p class="font-sans text-caption text-fg-tertiary">Loading…</p>
        </Match>

        <Match when={loadError() === "network"}>
          <Card elevation="flat" tone="danger" padding="md">
            <h2 class="font-serif text-h3 text-fg">Couldn't load proposals.</h2>
            <p class="font-sans text-body text-fg-secondary mt-2">
              Check your connection and refresh the page.
            </p>
          </Card>
        </Match>

        <Match when={resource() !== undefined}>
          <Show when={visibleItems().length > 0} fallback={<EmptyQueue variant={view()} />}>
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
                        "ring-2 ring-accent ring-offset-2 ring-offset-page list-none": isFocused(),
                      }}
                    >
                      <ProposalCard
                        item={item}
                        mode={isHistory() ? "readonly" : "actionable"}
                        onAccept={isHistory() ? undefined : onAccept}
                        onDiscard={isHistory() ? undefined : onDiscard}
                        onView={isHistory() ? undefined : onView}
                        onEditFirst={isHistory() ? undefined : onEditFirst}
                        onOpenSideBySide={isHistory() ? undefined : onOpenSideBySide}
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

      <Show when={peeked()} keyed>
        {(peek) => (
          <QuickView
            item={peek.item}
            index={peek.index}
            total={peek.total}
            hasPrev={peek.prevId !== null}
            hasNext={peek.nextId !== null}
            busy={busy[peek.item.proposal.proposal_id]}
            onClose={() => setPeekingId(null)}
            onPrev={() => peek.prevId && setPeekingId(peek.prevId)}
            onNext={() => peek.nextId && setPeekingId(peek.nextId)}
            onAccept={() => onPeekAccept(peek.item.proposal.proposal_id)}
            onDiscard={() => onPeekDiscard(peek.item.proposal.proposal_id)}
            onEditFirst={
              peek.item.body !== null && peek.item.badge !== "delete"
                ? () => onPeekEditFirst(peek.item.proposal.proposal_id)
                : undefined
            }
            onOpenSideBySide={(similar) =>
              onOpenSideBySide(peek.item.proposal.proposal_id, similar)
            }
          />
        )}
      </Show>

      <Show when={sbs()} keyed>
        {(view) => (
          <SideBySide
            item={view.item}
            existingNoteId={view.similar.note_id}
            existingPath={view.similar.path}
            similarity={view.similar.similarity}
            busy={busy[view.item.proposal.proposal_id]}
            onClose={() => setSideBySide(null)}
            onDiscard={() => onSbsDiscard(view.item.proposal.proposal_id)}
            onKeepBoth={() => onSbsKeepBoth(view.item.proposal.proposal_id)}
            onSupersede={() =>
              void onSbsSupersede(view.item.proposal.proposal_id, view.similar.note_id)
            }
            onMerge={
              props.onMergeProposal
                ? () => onSbsMerge(view.item.proposal.proposal_id, view.similar.note_id)
                : undefined
            }
          />
        )}
      </Show>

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
