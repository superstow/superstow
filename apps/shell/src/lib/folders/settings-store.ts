import { createResource, createSignal, type Resource } from "solid-js";
import { isServer } from "solid-js/web";
import type { FolderSetting, RootProposals } from "@/lib/api/types";
import { realtime } from "@/lib/realtime";
import { transport } from "@/lib/transport";

/**
 * Agent access rules, shared across every surface that reads or writes them:
 * the explorer's Agent access menu and badges, the settings card, and the
 * pairing flow.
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
let realtimeUnsub: (() => void) | null = null;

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
 * The root proposals setting, which lives in the rules document: refetched with
 * the rules, on the same signals. `saved` sets the value just written, so it
 * shows while the read after the write is still on its way.
 */
export function createRootProposalsResource(): {
  readonly resource: Resource<RootProposals>;
  readonly saved: (value: RootProposals) => void;
} {
  const [resource, { mutate }] = createResource(
    () => (!isServer && enabled() ? refetchTrigger() : null),
    () => transport.folders.settings.rootProposals(),
  );
  return { resource, saved: (value) => void mutate(value) };
}

/**
 * Flip the global enabled flag so every folder-settings resource starts
 * fetching. Idempotent; safe to call on every consumer's `onMount`.
 */
export function enableFolderSettingsOnClient(): void {
  if (isServer) return;
  if (!enabled()) setEnabled(true);
  // Rules changed on another device arrive as `vault.changed`.
  if (!realtimeUnsub) {
    realtimeUnsub = realtime.subscribeToEvents((event) => {
      if (event.type === "vault.changed" || event.type === "resync") refreshFolderSettings();
    });
  }
}

/**
 * Refetch the settings into every live store instance. Call after ANY write
 * to agent access (`set`, `delete`) wherever it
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
  realtimeUnsub?.();
  realtimeUnsub = null;
  setEnabled(false);
  setRefetchTrigger(0);
}

/** Test-only alias: reset module state so each test starts cold. */
export function _resetFolderSettingsStoreForTests(): void {
  resetFolderSettingsStore();
}
