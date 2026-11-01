import { createEffect, createRoot, createSignal } from "solid-js";
import type { Transport } from "./types";

/**
 * Whether the vault is open in this tab, readable without importing the
 * transport. The public pages only need this to choose between "Sign in" and
 * "Open your vault", and the transport would bring its crypto with it.
 */
const [open, setOpen] = createSignal(false);

export const vaultIsOpen = open;

/**
 * Keep the flag in step with `transport`'s lock state. The singleton calls it
 * once (singleton.ts); it lives as long as the module, like the transport.
 * Returns the disposer for tests.
 */
export function mirrorOpenState(transport: Pick<Transport, "isUnlocked">): () => void {
  return createRoot((dispose) => {
    createEffect(() => setOpen(transport.isUnlocked()));
    return dispose;
  });
}
