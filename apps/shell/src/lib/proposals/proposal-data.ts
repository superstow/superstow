/**
 * Shared types + projection used by the reviewing surface to turn the raw
 * Proposal wire shape into something cards can render directly.
 *
 * Body decryption runs through `transport.proposals.readBody`, which owns the
 * content key and AD reconstruction — card components stay presentation-only.
 */

import type { Bridge, Proposal } from "@/lib/api/types";
import { UNKNOWN_BRIDGE, UNKNOWN_BRIDGE_OPENING } from "@/lib/bridges/label";
import { type LinkNote, takenPath } from "@/lib/notes/links";
import { transport } from "@/lib/transport";
import type { BridgeNaming, EnvelopeErrorCode } from "@/lib/transport/errors";

export type ProposalBadge = "new" | "edit" | "move" | "auto-accepted";

export type DecryptedProposal = {
  readonly proposal: Proposal;
  readonly badge: ProposalBadge;
  readonly pairingLabel: string;
  /** The bridge's short code, as Settings shows it: two bridges on one machine
   *  share a name. */
  readonly pairingCode?: string;
  /** The list of bridges does not hold it: `pairingLabel` is the stand-in. */
  readonly bridgeUnknown?: true;
  /** Of a proposal kept behind: its bridge is no longer connected. */
  readonly bridgeGone?: true;
  readonly body: string | null;
  readonly decryptError?: EnvelopeErrorCode;
};

/**
 * Infer the card badge from the proposal shape. Auto-accepted proposals
 * (committed by a trusted-folder rule, surfaced only in History) get a
 * distinct badge so the user can see which writes bypassed review. New
 * proposals have no target (the agent is creating a note); moves and edits
 * target an existing note.
 */
function badgeFor(proposal: Proposal): ProposalBadge {
  if (proposal.auto_accepted) return "auto-accepted";
  if (proposal.move) return "move";
  return proposal.target_note_id === null ? "new" : "edit";
}

/**
 * The path a new note would land at (`path`, null: Unfiled) if one of the person's
 * notes in `notes` has it, else null. The agent is never told: the person picks
 * another path, or discards it.
 */
export function landingTaken(
  { target_note_id, lands_as, proposal_id }: Proposal,
  path: string | null | undefined,
  notes: ReadonlyArray<LinkNote>,
): string | null {
  if (target_note_id !== null || !path) return null;
  return takenPath(notes, new Map([[lands_as ?? proposal_id, path]]));
}

/** The reviewing surface's filter and sort. */
export type ProposalFilter = {
  readonly sources: ReadonlySet<string>;
  readonly badges: ReadonlySet<ProposalBadge>;
  readonly sort: "newest" | "oldest" | "by_source";
};

/**
 * The ids of `proposals` in the order the queue shows them under `filter`,
 * without opening any: what the review editor counts its place in. Not moves,
 * which have no text to review: the queue settles them.
 */
export function queueOrder(
  proposals: ReadonlyArray<Proposal>,
  bridges: ReadonlyArray<ProposalSource>,
  filter: ProposalFilter,
): ReadonlyArray<string> {
  const labels = new Map(bridges.map((b) => [b.bridge_id, b.label]));
  const items = proposals
    .filter((proposal) => !proposal.move)
    .map((proposal) => ({
      proposal,
      badge: badgeFor(proposal),
      pairingLabel: labels.get(proposal.pairing_id) ?? UNKNOWN_BRIDGE,
    }));
  return applyFilters(items, filter).map((item) => item.proposal.proposal_id);
}

/** What a card needs of the bridge a proposal came from. */
export type ProposalSource = Pick<Bridge, "bridge_id" | "label" | "fingerprint" | "revoked_at">;

/**
 * Open each proposal and name the bridge it came from. Each is opened here,
 * so a caller that shows one passes only that one.
 */
export async function projectProposals(
  proposals: ReadonlyArray<Proposal>,
  bridges: ReadonlyArray<ProposalSource>,
): Promise<ReadonlyArray<DecryptedProposal>> {
  const byId = new Map(bridges.map((b) => [b.bridge_id, b]));
  return Promise.all(
    proposals.map(async (proposal) => {
      const decrypted = await transport.proposals.readBody(proposal);
      const bridge = byId.get(proposal.pairing_id);
      return {
        proposal,
        badge: badgeFor(proposal),
        pairingLabel: bridge?.label ?? UNKNOWN_BRIDGE,
        ...(bridge ? {} : { bridgeUnknown: true as const }),
        ...(bridge?.fingerprint ? { pairingCode: bridge.fingerprint } : {}),
        ...(proposal.kept_behind && (!bridge || bridge.revoked_at)
          ? { bridgeGone: true as const }
          : {}),
        body: "body" in decrypted ? decrypted.body : null,
        decryptError: "decryptError" in decrypted ? decrypted.decryptError : undefined,
      };
    }),
  );
}

/**
 * How a settled proposal ended, in the words of the buttons that settle it.
 * Rejected is only ever this browser declining a new note proposed into a
 * private folder: the person's own Discard dismisses. Null while it waits.
 */
export function outcomeOf(proposal: Pick<Proposal, "status">): string | null {
  switch (proposal.status) {
    case "accepted":
      return "Accepted";
    case "dismissed":
      return "Discarded";
    case "rejected":
      return "Declined: its folder is private";
    case "pending":
      return null;
  }
}

/** Who proposed it: the bridge's name, and its short code when known. */
export const bridgeName = (item: Pick<DecryptedProposal, "pairingLabel" | "pairingCode">) =>
  item.pairingCode ? `${item.pairingLabel} (${item.pairingCode})` : item.pairingLabel;

/** `bridgeName`, in both the forms a sentence needs. */
export const bridgeNaming = (
  item: Pick<DecryptedProposal, "pairingLabel" | "pairingCode" | "bridgeUnknown">,
): BridgeNaming => {
  const inline = bridgeName(item);
  return { inline, opening: item.bridgeUnknown ? UNKNOWN_BRIDGE_OPENING : inline };
};

/**
 * Filter + sort the projected list per the reviewing-surface controls.
 * Pure: no side effects, no caching — the caller wraps in a createMemo.
 */
export function applyFilters<
  T extends Pick<DecryptedProposal, "proposal" | "badge" | "pairingLabel">,
>(items: ReadonlyArray<T>, filter: ProposalFilter): ReadonlyArray<T> {
  const filtered = items.filter((item) => {
    if (filter.sources.size > 0 && !filter.sources.has(item.proposal.pairing_id)) {
      return false;
    }
    if (filter.badges.size > 0 && !filter.badges.has(item.badge)) {
      return false;
    }
    return true;
  });
  // When it was resolved, for History: one dealt with just now is the newest,
  // however long it waited. A pending one has only when it was made.
  const when = (item: T) => item.proposal.resolved_at ?? item.proposal.created_at;
  const sorted = [...filtered];
  switch (filter.sort) {
    case "newest":
      sorted.sort((a, b) => when(b).localeCompare(when(a)));
      break;
    case "oldest":
      sorted.sort((a, b) => when(a).localeCompare(when(b)));
      break;
    case "by_source":
      sorted.sort((a, b) => {
        const cmp = a.pairingLabel.localeCompare(b.pairingLabel);
        if (cmp !== 0) return cmp;
        return when(b).localeCompare(when(a));
      });
      break;
  }
  return sorted;
}
