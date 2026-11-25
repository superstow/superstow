/**
 * Where a note came from, as its frontmatter drawer says it: an agent's
 * bridge, an import, or Superstow itself.
 */

import type { AgentProvenance, McpPairing } from "@/lib/api/types";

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
  | { readonly state: "ready"; readonly pairings: ReadonlyArray<McpPairing> };

export const DISCONNECTED_BRIDGE = "a disconnected bridge";
/** The list would not load, so whether it is still connected is unknown. */
export const UNKNOWN_BRIDGE = "a bridge";

/**
 * A bridge's name as it is now, so a rename shows on every note it wrote. One
 * that was disconnected, or is gone from the list, is named as such: its id
 * means nothing to a person.
 */
export function bridgeName(pairingId: string, lookup: BridgeLookup): string | null {
  if (lookup.state === "loading") return null;
  if (lookup.state === "failed") return UNKNOWN_BRIDGE;
  const pairing = lookup.pairings.find((p) => p.pairing_id === pairingId);
  return pairing && pairing.revoked_at === null ? pairing.label : DISCONNECTED_BRIDGE;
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
