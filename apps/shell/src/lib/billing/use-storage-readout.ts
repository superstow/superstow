import { createMemo, createResource, onCleanup, onMount } from "solid-js";
import { type StorageReadout, storageReadout } from "@/lib/billing/storage-readout";
import { IS_DESKTOP } from "@/lib/platform";
import { transport } from "@/lib/transport";

/**
 * The storage readout for the explorer footer, or undefined while loading,
 * on failure, or on the desktop build (which has no hosted plan, and whose
 * transport refuses billing calls).
 *
 * Read through `.latest` and only once loaded, so neither the first load nor
 * a refetch suspends whatever boundary the footer sits under. Refreshed whenever the
 * tab becomes visible again, so the figure catches up after a session of
 * writing without polling.
 */
export function useStorageReadout(): () => StorageReadout | undefined {
  const [summary, { refetch }] = createResource(
    () => !IS_DESKTOP,
    () => transport.billing.summary(),
  );
  onMount(() => {
    const onVisible = () => {
      if (document.visibilityState === "visible" && !IS_DESKTOP) void refetch();
    };
    document.addEventListener("visibilitychange", onVisible);
    onCleanup(() => document.removeEventListener("visibilitychange", onVisible));
  });
  return createMemo(() => {
    // Only touch the value once it exists: before the first load, reading
    // it would suspend, and after a failure it would throw.
    if (summary.state !== "ready" && summary.state !== "refreshing") return undefined;
    return storageReadout(summary.latest as NonNullable<typeof summary.latest>);
  });
}
