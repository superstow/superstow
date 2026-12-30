import type { Accessor } from "solid-js";
import type { Bridge } from "@/lib/api/types";
import { realtime } from "@/lib/realtime";
import { transport } from "@/lib/transport";
import { createSharedQuery, type MountRead } from "@/lib/ui/shared-query";

/**
 * The account's bridges, to name who proposed what, wrote which note, or did
 * what a notice says. One list read serves every mounted reader. It is read
 * again when a bridge connects or disconnects, when the connection missed
 * events, and when an event names a bridge it does not hold yet.
 *
 * For labels, and the notice of a newer bridge, only. The transport reads the
 * list afresh wherever sealing or sharing turns on it, and never through this.
 * A name it does not hold is `UNKNOWN_BRIDGE` (`./label`).
 */

/** What a label is made of, and what says a bridge in use is out of date (the
 *  day it was last used, not the moment, which every call moves): a read that
 *  changes none of it changes nothing shown. */
const labelled = (list: ReadonlyArray<Bridge>) =>
  JSON.stringify(
    list.map((b) => [
      b.bridge_id,
      b.label,
      b.fingerprint,
      b.revoked_at,
      b.client_version,
      b.last_used_at?.slice(0, 10),
    ]),
  );

const directory = createSharedQuery<ReadonlyArray<Bridge>>(() => transport.bridges.list(), {
  equals: (a, b) => labelled(a) === labelled(b),
  watch: (query) =>
    realtime.subscribeToEvents((event) => {
      switch (event.type) {
        case "bridge.connected":
        case "bridge.disconnected":
        case "resync":
          query.invalidate();
          break;
        case "proposal.created":
        case "proposal.resolved":
          if (event.bridge_id && !byId().has(event.bridge_id)) query.invalidate();
          break;
        default:
          break;
      }
    }),
});

const indexed = new WeakMap<ReadonlyArray<Bridge>, ReadonlyMap<string, Bridge>>();
const NONE: ReadonlyArray<Bridge> = [];

/** The list by id, built once per list read. */
function byId(): ReadonlyMap<string, Bridge> {
  const list = directory.value() ?? NONE;
  let map = indexed.get(list);
  if (!map) {
    map = new Map(list.map((b) => [b.bridge_id, b]));
    indexed.set(list, map);
  }
  return map;
}

export interface BridgeDirectory {
  /** Every bridge the account lists, disconnected ones too; empty until read. */
  readonly bridges: Accessor<ReadonlyArray<Bridge>>;
  /** Whether a list is held, or why not: still loading, or the read failed. */
  readonly state: Accessor<"loading" | "failed" | "ready">;
  /** How the read this reader asked for on mount went. */
  readonly mountRead: Accessor<MountRead>;
  /** True once that read has landed or failed. */
  readonly settled: Accessor<boolean>;
  /** Why the last read failed; undefined once one lands. */
  readonly error: Accessor<unknown>;
  /** A bridge by id, connected or not. */
  readonly find: (bridgeId: string) => Bridge | undefined;
  /** A bridge's name, or null while it is not known. */
  readonly nameOf: (bridgeId: string) => string | null;
}

const bridges = () => directory.value() ?? NONE;
const state = (): "loading" | "failed" | "ready" =>
  directory.value() !== undefined
    ? "ready"
    : directory.error() !== undefined
      ? "failed"
      : "loading";
const find = (bridgeId: string) => byId().get(bridgeId);
const nameOf = (bridgeId: string) => find(bridgeId)?.label ?? null;

/** The directory, kept while the calling component is mounted, and read on
 *  mount unless the caller reads it itself (`read: "none"`). */
export function useBridgeDirectory(opts?: { readonly read?: "shared" | "none" }): BridgeDirectory {
  const mountRead = directory.use(opts);
  const settled = () => mountRead() !== "reading";
  return { bridges, state, mountRead, settled, error: directory.error, find, nameOf };
}

/** Read the list, sharing a read already out. True if it landed. */
export function loadBridgeDirectory(): Promise<boolean> {
  return directory.load();
}

/** Read the list again, say after a bridge may have been renamed. True if it
 *  landed. */
export function refreshBridgeDirectory(): Promise<boolean> {
  return directory.refresh();
}

/** Forget the list and any read in flight: at the end of a session, and
 *  between test suites. */
export function resetBridgeDirectory(): void {
  directory.reset();
}
