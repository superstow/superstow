import { createMemo, createResource, createSignal } from "solid-js";
import { isServer } from "solid-js/web";
import { api } from "@/lib/api/client";
import type { NoteMetadata } from "@/lib/api/types";

/**
 * Single source of truth for the account's note list. One resource at
 * module scope means navigating between signed-in routes doesn't pay
 * a fresh fetch per Sidebar mount. Mutations call `refetchNotes()` and
 * every consumer sees the new data via Solid's reactive read.
 *
 * Include-deleted lives in this layer too — the Trash pseudo-folder
 * needs the soft-deleted records that the default list filters out.
 */

// Gate the resource source on an "enabled" flag so the first fetch
// doesn't fire at module load (before SSR/test fetch interceptors are
// installed). The Sidebar enables on mount via ensureNotesLoaded(); a
// monotonically-increasing trigger drives refetches afterwards.
//
// SSR is a no-op: the resource source returns null on the server, so
// the fetcher never fires and the SSR pass renders the cold-start
// "Loading…" branch. The client hydrates into the same state, then
// onMount flips enabled and the first fetch runs — no DOM mismatch.
const [enabled, setEnabled] = createSignal(false);
const [refetchTrigger, setRefetchTrigger] = createSignal(0);

const [resource, { refetch }] = createResource(
  () => (!isServer && enabled() ? refetchTrigger() : null),
  () => api.notes.list({ include_deleted: true }),
);

export function ensureNotesLoaded(): void {
  if (isServer) return;
  if (!enabled()) setEnabled(true);
}

/** Raw resource accessor — exposes `.loading` / `.error` for surfaces. */
export const allNotesResource = resource;

/** All notes including soft-deleted. Empty array while loading. */
export const allNotes = (): ReadonlyArray<NoteMetadata> => {
  // Don't touch the unresolved resource server-side — reading throws
  // outside a Suspense boundary. SSR always sees an empty list; the
  // client fetches on mount.
  if (isServer) return [];
  return resource() ?? [];
};

export const liveNotes = createMemo<ReadonlyArray<NoteMetadata>>(() =>
  allNotes().filter((n) => n.deleted_at === null),
);

export const trashedNotes = createMemo<ReadonlyArray<NoteMetadata>>(() =>
  allNotes().filter((n) => n.deleted_at !== null),
);

export async function refetchNotes(): Promise<void> {
  if (isServer) return;
  setEnabled(true);
  setRefetchTrigger((n) => n + 1);
  await refetch();
}
