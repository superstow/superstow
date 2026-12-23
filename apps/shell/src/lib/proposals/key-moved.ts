import { createSignal } from "solid-js";
import { hearOtherTabs, tellOtherTabs } from "@/lib/session/other-tabs";
import { accountId } from "@/lib/session/store";
import { transport } from "@/lib/transport";
import { UNDO_OLDER_KEY } from "@/lib/transport/errors";

/**
 * The shared key a disconnect or Re-secure moved to, in this tab or another
 * tab of this browser, for the account it moved for. An Undo already offered
 * for a bridge's proposal sealed under an older key would be refused, so it
 * is offered no more.
 *
 * Another tab's word is taken only to stop offering an Undo, which is the safe
 * side: this tab's own key and seals follow the server, read as ever.
 */
const [moved, setMoved] = createSignal<{ readonly accountId: string; readonly version: number }>();

function heard(account: string, version: number): void {
  setMoved((was) =>
    was && was.accountId === account && was.version >= version
      ? was
      : { accountId: account, version },
  );
}

// From the start: a move heard before an Undo is offered counts too, since
// another tab's move reaches this tab's own reads only later.
transport.onSharedKeyMoved((version) => {
  const account = accountId();
  if (account !== null) heard(account, version);
});
hearOtherTabs((signal) => {
  if (signal.kind === "key-moved") heard(signal.accountId, signal.version);
});

/**
 * Tell the other tabs each move this page makes. Started by the app layout,
 * so it runs on every page that can move the key (Settings among them), not
 * only on those that show an Undo. Returns the way to stop.
 */
export function relayKeyMoves(): () => void {
  return transport.onSharedKeyMoved((version) => {
    const account = accountId();
    if (account !== null) tellOtherTabs({ kind: "key-moved", accountId: account, version });
  });
}

/**
 * Why an Undo for a proposal sealed under `sealKey` will be refused since an
 * Undo for it was offered, or null while it still works. Reactive: read it
 * where the Undo is shown, and it changes as soon as the key moves.
 */
export function undoLostSince(sealKey: number | undefined): string | null {
  const now = moved();
  if (!sealKey || !now || now.accountId !== accountId()) return null;
  return sealKey < now.version ? UNDO_OLDER_KEY : null;
}

/** Test seam: forget the moves heard between tests, as a fresh page would. */
export function _resetKeyMovesForTests(): void {
  setMoved(undefined);
}
