import { createMemo, createResource, createSignal, type Resource } from "solid-js";
import { isServer } from "solid-js/web";
import { subscribeToEvents } from "@/lib/api/realtime";
import type { NoteMetadata } from "@/lib/api/types";
import { transport } from "@/lib/transport";

/**
 * Notes-list state for the explorer.
 *
 * The Solid resource is per-instance (built via `createNotesStore`)
 * because a module-scoped `createResource` has no owner and trips
 * `prepareResource` during SSR. To still keep instances in lockstep,
 * the source watches module-scoped `enabled` + `refetchTrigger`
 * signals; flipping either causes every mounted store to re-evaluate
 * and refetch.
 *
 * Server-side `enabled` is always false, so the source returns null,
 * the fetcher never fires, and `.loading` stays false — server and
 * the hydrating client both render the same "no notes yet" content.
 * The client flips `enabled` on the first `onMount`.
 */

const [enabled, setEnabled] = createSignal(false);
const [refetchTrigger, setRefetchTrigger] = createSignal(0);

/**
 * Optimistic metadata overlay: `note_id → partial metadata` applied on top
 * of the fetched list. Lets a metadata edit (frontmatter, structure, path)
 * reflect instantly with NO network round-trip and NO global re-render —
 * `allNotes` preserves object identity for every unpatched note, so only the
 * edited note's row recomputes. A full `refetchNotes()` clears the overlay
 * (the fresh server list is then authoritative).
 */
const [overlay, setOverlay] = createSignal<ReadonlyMap<string, Partial<NoteMetadata>>>(new Map());

// One realtime subscription for the whole app. When ANOTHER client (device,
// tab, or MCP agent) changes a note, `note.updated` arrives and we reconcile
// by refetching. The server excludes a client its OWN writes (origin
// exclusion), so this never fires for the local optimistic edits the overlay
// already reflects — no autosave churn. Debounced so a reconnect's replay
// burst collapses into a single refetch.
let realtimeUnsub: (() => void) | null = null;
let reconcileTimer: ReturnType<typeof setTimeout> | null = null;
const pendingReconcile = new Set<string>();

function scheduleReconcile(noteId: string): void {
  pendingReconcile.add(noteId);
  if (reconcileTimer !== null) return;
  reconcileTimer = setTimeout(() => {
    reconcileTimer = null;
    const ids = [...pendingReconcile];
    pendingReconcile.clear();
    // Drop ONLY the overlays for notes that changed remotely, then refetch.
    // A blanket overlay clear would discard other notes' still-in-flight
    // optimistic edits and briefly revert them to the pre-edit server value.
    setOverlay((prev) => {
      let next: Map<string, Partial<NoteMetadata>> | null = null;
      for (const id of ids) {
        if (prev.has(id)) {
          next ??= new Map(prev);
          next.delete(id);
        }
      }
      return next ?? prev;
    });
    setRefetchTrigger((n) => n + 1);
  }, 200);
}

export type NotesResource = Resource<ReadonlyArray<NoteMetadata>>;

export type NotesStore = {
  readonly resource: NotesResource;
  readonly allNotes: () => ReadonlyArray<NoteMetadata>;
  readonly liveNotes: () => ReadonlyArray<NoteMetadata>;
  readonly trashedNotes: () => ReadonlyArray<NoteMetadata>;
};

export function createNotesStore(): NotesStore {
  const [resource] = createResource(
    () => (!isServer && enabled() ? refetchTrigger() : null),
    () => transport.notes.list({ include_deleted: true }),
  );

  // Short-circuit on SSR — reading an unresolved resource throws via
  // prepareResource.
  const allNotes = createMemo<ReadonlyArray<NoteMetadata>>(() => {
    if (isServer) return [];
    // Read `.latest`, NOT `resource()`. A mutation refetches by bumping the
    // resource's SOURCE signal (refetchTrigger), and reading `resource()` after
    // a source change SUSPENDS — which, because the explorer sits under the
    // root <Suspense>, blanks the WHOLE app on every create/delete/convert.
    // `.latest` keeps the previous list visible during the refetch and never
    // suspends, so the refetch is invisible (the keyed tree reconciles the diff).
    const base = resource.latest ?? [];
    const ov = overlay();
    if (ov.size === 0) return base;
    // Merge optimistic patches, keeping identity for unpatched notes so
    // `<For>` only re-renders the rows that actually changed.
    return base.map((n) => {
      const patch = ov.get(n.note_id);
      return patch ? { ...n, ...patch } : n;
    });
  });
  const liveNotes = createMemo<ReadonlyArray<NoteMetadata>>(() =>
    allNotes().filter((n) => n.deleted_at === null),
  );
  const trashedNotes = createMemo<ReadonlyArray<NoteMetadata>>(() =>
    allNotes().filter((n) => n.deleted_at !== null),
  );

  return { resource, allNotes, liveNotes, trashedNotes };
}

/**
 * Flip the global enabled flag so every notes resource starts fetching.
 * Idempotent; safe to call on every `onMount`.
 */
export function enableNotesOnClient(): void {
  if (isServer) return;
  if (!enabled()) setEnabled(true);
  if (!realtimeUnsub) {
    realtimeUnsub = subscribeToEvents((event) => {
      if (event.type === "note.updated") scheduleReconcile(event.note_id);
    });
  }
}

/**
 * Apply an optimistic metadata patch to a single note — instant, local, no
 * network. Use for metadata edits (frontmatter, structure, path) that should
 * persist in the background without re-fetching the whole list or re-rendering
 * the tree. The caller still persists via `transport.notes.updateMetadata` and can
 * `refetchNotes()` to reconcile on failure.
 */
export function applyNoteMetadata(noteId: string, patch: Partial<NoteMetadata>): void {
  if (isServer) return;
  setOverlay((prev) => {
    const next = new Map(prev);
    next.set(noteId, { ...next.get(noteId), ...patch });
    return next;
  });
}

/**
 * Drop a single note's optimistic overlay entry, reverting it to the last
 * fetched server value. Used to reconcile a *failed* background write without
 * discarding other notes' still-valid pending edits (a blanket `refetchNotes`
 * would wipe the whole overlay).
 */
export function clearNoteOverlay(noteId: string): void {
  if (isServer) return;
  setOverlay((prev) => {
    if (!prev.has(noteId)) return prev;
    const next = new Map(prev);
    next.delete(noteId);
    return next;
  });
}

/**
 * Bump the trigger so every live notes resource refetches. Clears the
 * optimistic overlay first — the fresh server list is authoritative. Use for
 * structural changes (create / delete / rename-move) that the overlay can't
 * express, or to reconcile after a failed optimistic write.
 */
export function refetchNotes(): void {
  if (isServer) return;
  setOverlay(new Map());
  setRefetchTrigger((n) => n + 1);
}

/**
 * Drop all module-scoped notes state — the fetch enablement, the refetch
 * trigger, and the optimistic overlay. Called on sign-out so one account's
 * (routing-visible) note metadata doesn't reside in memory into the next
 * session. The per-instance resources are disposed when their owning
 * components unmount on the sign-out navigation.
 */
export function resetNotesStore(): void {
  setEnabled(false);
  setRefetchTrigger(0);
  setOverlay(new Map());
  if (reconcileTimer !== null) {
    clearTimeout(reconcileTimer);
    reconcileTimer = null;
  }
  pendingReconcile.clear();
  realtimeUnsub?.();
  realtimeUnsub = null;
}

/** Test-only alias: reset module state so each test starts cold. */
export function _resetNotesStoreForTests(): void {
  resetNotesStore();
}
