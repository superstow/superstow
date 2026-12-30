/**
 * A newer bridge is out than one the account uses. It never updates by itself
 * (it holds the shared key, so its version is pinned), so the bell says so
 * until each bridge has moved or it is dismissed here, once for each version.
 */

import { type Accessor, createMemo, createSignal } from "solid-js";
import { refreshBridgeDirectory, useBridgeDirectory } from "@/lib/bridges/directory";
import { bridgeNameInText, UNKNOWN_BRIDGE, UNKNOWN_BRIDGE_OPENING } from "@/lib/bridges/label";
import { BRIDGE_VERSION } from "@/lib/bridges/setup";
import { newerBridgeThan } from "@/lib/bridges/version";
import { applyDismissedBridgeUpdate, getDismissedBridgeUpdate } from "@/lib/theme";
import { onPageReturn } from "@/lib/ui/page-return";

export const BRIDGE_UPDATE_TITLE = "A newer bridge is available";

/** A bridge unused for longer is likely gone, with nothing left to update. */
const IN_USE_MS = 30 * 24 * 60 * 60 * 1000;

/** The most bridges named; past this the rest are counted. */
const MAX_NAMED = 3;

/** "a", "a and b", "a, b and c", then "a, b and 2 more". */
function listed(names: ReadonlyArray<string>): string {
  const parts =
    names.length > MAX_NAMED
      ? [...names.slice(0, MAX_NAMED - 1), `${names.length - MAX_NAMED + 1} more`]
      : names;
  return parts.length > 1
    ? `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`
    : (parts[0] ?? "");
}

/** What the notice says, up to the link to Settings that ends it. */
export function bridgeUpdateText(names: ReadonlyArray<string>): string {
  const [are, paste] =
    names.length > 1
      ? ["are on older versions", "each agent that uses one"]
      : ["is on an older version", "the agent that uses it"];
  return `${listed(names)} ${are}. Superstow's bridge ${BRIDGE_VERSION} is out. Copy the prompt and paste it into ${paste}, or change it yourself in`;
}

/** The names of the bridges to update while there is something to say, else
 *  null, and how to dismiss it. */
export function useBridgeUpdate(): {
  readonly current: Accessor<ReadonlyArray<string> | null>;
  readonly dismiss: () => void;
} {
  const directory = useBridgeDirectory();
  // Held here too, so it goes even where storage is refused.
  const [dismissed, setDismissed] = createSignal(false);
  const current = createMemo(() => {
    if (dismissed()) return null;
    const since = Date.now() - IN_USE_MS;
    const names = directory
      .bridges()
      .filter(
        (b) =>
          b.revoked_at === null &&
          b.last_used_at !== null &&
          Date.parse(b.last_used_at) >= since &&
          newerBridgeThan(b.client_version) !== null,
      )
      .map(
        (b, i) => bridgeNameInText(b.label) ?? (i === 0 ? UNKNOWN_BRIDGE_OPENING : UNKNOWN_BRIDGE),
      );
    return names.length === 0 || getDismissedBridgeUpdate() === BRIDGE_VERSION ? null : names;
  });

  // The person comes back here from updating it.
  onPageReturn(
    () => current() !== null,
    () => void refreshBridgeDirectory(),
  );

  return {
    current,
    dismiss: () => {
      setDismissed(true);
      applyDismissedBridgeUpdate(BRIDGE_VERSION);
    },
  };
}
