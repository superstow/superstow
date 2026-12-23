import { createResource, createSignal, type Resource } from "solid-js";
import { isServer } from "solid-js/web";
import type { FolderSetting } from "@/lib/api/types";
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
 * all of them in lockstep. The transport says when this tab has written the
 * rules and the event stream when another has, so no caller has to ask for a
 * refresh, and a write that changes the rules on the way to something else (a
 * trash, a rename) cannot leave the old levels showing.
 */

const [enabled, setEnabled] = createSignal(false);
const [refetchTrigger, setRefetchTrigger] = createSignal(0);
let stopListening: (() => void) | null = null;

/**
 * Moves each time the rules may have changed; null until the client has enabled
 * the store. For the source of a resource that reads what the rules decide.
 */
export function rulesRevision(): number | null {
  return !isServer && enabled() ? refetchTrigger() : null;
}

export type FolderSettingsStore = {
  readonly resource: Resource<ReadonlyArray<FolderSetting>>;
};

export function createFolderSettingsStore(): FolderSettingsStore {
  // Read via `.latest` at the call sites (the explorer-reactivity guardrail):
  // a refetch never suspends the tree under the root <Suspense>.
  const [resource] = createResource(rulesRevision, () => transport.folders.settings.list());
  return { resource };
}

/**
 * One setting that lives in the rules document (root proposals, the default
 * level): refetched with the rules, on the same signals. `saved` sets the value
 * just written, so it shows while the read after the write is still on its way.
 */
export function createRuleSettingResource<T extends string>(
  read: () => Promise<T>,
): {
  readonly resource: Resource<T>;
  readonly saved: (value: T) => void;
} {
  const [resource, { mutate }] = createResource(rulesRevision, () => read());
  return { resource, saved: (value) => void mutate(() => value) };
}

/**
 * Flip the global enabled flag so every folder-settings resource starts
 * fetching. Idempotent; safe to call on every consumer's `onMount`.
 */
export function enableFolderSettingsOnClient(): void {
  if (isServer) return;
  if (!enabled()) setEnabled(true);
  if (stopListening) return;
  const refetch = () => setRefetchTrigger((n) => n + 1);
  // Rules changed on another device arrive as `vault.changed`, which the server
  // never sends to the tab that made the change.
  const stopEvents = realtime.subscribeToEvents((event) => {
    if (event.type === "vault.changed" || event.type === "resync") refetch();
  });
  const stopWrites = transport.folders.settings.onWritten(refetch);
  stopListening = () => {
    stopEvents();
    stopWrites();
  };
}

/**
 * Drop all module-scoped folder-settings state, called on sign-out alongside
 * the notes-store reset so one account's sharing decisions don't reside in
 * memory into the next session.
 */
export function resetFolderSettingsStore(): void {
  stopListening?.();
  stopListening = null;
  setEnabled(false);
  setRefetchTrigger(0);
}

/** Test-only alias: reset module state so each test starts cold. */
export function _resetFolderSettingsStoreForTests(): void {
  resetFolderSettingsStore();
}
