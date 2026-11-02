import { createMemo } from "solid-js";
import type { BillingSummary } from "@/lib/api/types";
import { type StorageReadout, storageReadout } from "@/lib/billing/storage-readout";

/** The storage readout for the explorer footer, or undefined until the
 *  account's plan has loaded. */
export function useStorageReadout(
  summary: () => BillingSummary | undefined,
): () => StorageReadout | undefined {
  return createMemo(() => {
    const loaded = summary();
    return loaded && storageReadout(loaded);
  });
}
