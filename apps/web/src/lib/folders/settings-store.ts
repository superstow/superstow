import { createResource, createSignal, type Resource } from "solid-js";
import { isServer } from "solid-js/web";
import type { FolderSetting } from "@/lib/api/types";
import { transport } from "@/lib/transport";

/**
 * Folder-settings state (agent-readability + trust) shared across every
 * surface that reads or writes it: the explorer's share/trust actions and
 * badges, the settings cards, and the pairing flow.
 *
 * The same problem the notes store solved, the same solution: the Solid
 * resource is per-instance (a module-scoped one has no owner and trips
 * `prepareResource` during SSR) but every instance's source watches
 * module-scoped `enabled` + `refetchTrigger` signals, so a bump refetches
 * all of them in lockstep. A share or unshare made in the explorer is
 * therefore visible in the settings cards the moment it lands, and
 * vice versa — no surface holds a private copy that only its own writes
 * can update.
 */

const [enabled, setEnabled] = createSignal(false);
const [refetchTrigger, setRefetchTrigger] = createSignal(0);

export type FolderSettingsStore = {
  readonly resource: Resource<ReadonlyArray<FolderSetting>>;
};

export function createFolderSettingsStore(): FolderSettingsStore {
  // Read via `.latest` at the call sites (the explorer-reactivity guardrail):
  // a refetch never suspends the tree under the root <Suspense>.
  const [resource] = createResource(
    () => (!isServer && enabled() ? refetchTrigger() : null),
    () => transport.folders.settings.list(),
  );
  return { resource };
}

/**
 * Flip the global enabled flag so every folder-settings resource starts
 * fetching. Idempotent; safe to call on every consumer's `onMount`.
 */
export function enableFolderSettingsOnClient(): void {
  if (isServer) return;
  if (!enabled()) setEnabled(true);
}

/**
 * Refetch the settings into every live store instance. Call after ANY write
 * to folder settings (`setAgentReadable`, `upsert`, `delete`) wherever it
 * happens — explorer menu, settings card, pairing flow — so no surface is
 * left showing a stale view of what agents can read.
 */
export function refreshFolderSettings(): void {
  if (isServer) return;
  setRefetchTrigger((n) => n + 1);
}

/**
 * Drop all module-scoped folder-settings state, called on sign-out alongside
 * the notes-store reset so one account's sharing decisions don't reside in
 * memory into the next session.
 */
export function resetFolderSettingsStore(): void {
  setEnabled(false);
  setRefetchTrigger(0);
}

/** Test-only alias: reset module state so each test starts cold. */
export function _resetFolderSettingsStoreForTests(): void {
  resetFolderSettingsStore();
}
