/**
 * Where a note came from, as its frontmatter drawer says it: an agent's
 * bridge, an import, or Superstow itself.
 */

import type { AgentProvenance, Bridge } from "@/lib/api/types";
import { UNKNOWN_BRIDGE } from "@/lib/bridges/label";

export type NoteOrigin =
  | {
      readonly kind: "agent";
      /** The bridge's name; null while it is still being looked up. */
      readonly from: string | null;
      readonly provenance: AgentProvenance;
    }
  | { readonly kind: "imported" }
  | { readonly kind: "superstow" };

/** The bridges as far as the drawer knows them. */
export type BridgeLookup =
  | { readonly state: "loading" }
  | { readonly state: "failed" }
  | {
      readonly state: "ready";
      readonly find: (bridgeId: string) => Pick<Bridge, "label" | "revoked_at"> | undefined;
    };

export const DISCONNECTED_BRIDGE = "a disconnected bridge";

/**
 * A bridge's name as it is now, so a rename shows on every note it wrote. One
 * that was disconnected, or is gone from the list, is named as such: its id
 * means nothing to a person.
 */
export function bridgeName(pairingId: string, lookup: BridgeLookup): string | null {
  if (lookup.state === "loading") return null;
  // The list would not load, so whether it is still connected is unknown.
  if (lookup.state === "failed") return UNKNOWN_BRIDGE;
  const bridge = lookup.find(pairingId);
  return bridge && !bridge.revoked_at ? bridge.label : DISCONNECTED_BRIDGE;
}

/**
 * Every note has one. An agent's record wins; otherwise an import's marker;
 * otherwise Superstow, which is also what a note older than the marker reads
 * as, imported or not, since the two cannot be told apart.
 */
export function noteOrigin(
  note: { readonly origin?: AgentProvenance; readonly imported?: true },
  lookup: BridgeLookup,
): NoteOrigin {
  if (note.origin) {
    return {
      kind: "agent",
      from: bridgeName(note.origin.pairing_id, lookup),
      provenance: note.origin,
    };
  }
  return note.imported ? { kind: "imported" } : { kind: "superstow" };
}
