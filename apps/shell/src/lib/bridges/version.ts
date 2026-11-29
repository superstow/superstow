/**
 * Whether a connected bridge is older than the one this app was built with.
 * Each bridge reports its version to the server as it calls; anything that does
 * not parse, or a bridge that has not reported yet, means no notice.
 */
import { BRIDGE_VERSION } from "./setup";

type Triple = readonly [number, number, number];

const VERSION = /^(\d+)\.(\d+)\.(\d+)(?:[-+][0-9A-Za-z.+-]+)?$/;

/** `major.minor.patch`, ignoring a pre-release or build suffix, or null. */
function parse(version: string): Triple | null {
  const m = VERSION.exec(version);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** Whether `latest` is a newer release than `version`; false if either does not parse. */
export function isNewerBridge(latest: string, version: string): boolean {
  const l = parse(latest);
  const v = parse(version);
  if (!l || !v) return false;
  for (let i = 0; i < 3; i++) {
    if (l[i] !== v[i]) return (l[i] ?? 0) > (v[i] ?? 0);
  }
  return false;
}

/** The newer bridge to move to from `clientVersion`, or null when there is none. */
export function newerBridgeThan(
  clientVersion: string | null | undefined,
  latest: string = BRIDGE_VERSION,
): string | null {
  return clientVersion && isNewerBridge(latest, clientVersion) ? latest : null;
}
