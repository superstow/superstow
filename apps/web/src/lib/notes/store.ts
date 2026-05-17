import { createMemo, createResource, createSignal, type Resource } from "solid-js";
import { isServer } from "solid-js/web";
import { api } from "@/lib/api/client";
import type { NoteMetadata } from "@/lib/api/types";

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
    () => api.notes.list({ include_deleted: true }),
  );

  // Short-circuit on SSR — reading an unresolved resource throws via
  // prepareResource.
  const allNotes = createMemo<ReadonlyArray<NoteMetadata>>(() => {
    if (isServer) return [];
    return resource() ?? [];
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
}

/** Bump the trigger so every live notes resource refetches. */
export function refetchNotes(): void {
  if (isServer) return;
  setRefetchTrigger((n) => n + 1);
}

/** Test-only: reset module state so each test starts cold. */
export function _resetNotesStoreForTests(): void {
  setEnabled(false);
  setRefetchTrigger(0);
}
