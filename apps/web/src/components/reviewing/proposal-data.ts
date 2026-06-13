/**
 * Shared types + decoder used by the reviewing surface to project the raw
 * Proposal wire shape into something cards can render directly.
 *
 * Decryption is per-proposal and synchronous once the content key is in
 * memory. AD reconstruction lives here so card components stay
 * presentation-only.
 */

import type { McpPairing, Proposal } from "@/lib/api/types";
import {
  adForProposal,
  decryptEnvelope,
  EnvelopeError,
  type EnvelopeErrorCode,
} from "@/lib/crypto";

const textDecoder = new TextDecoder();

export type ProposalBadge = "new" | "edit" | "delete" | "auto-accepted";

export type DecryptedProposal = {
  readonly proposal: Proposal;
  readonly badge: ProposalBadge;
  readonly pairingLabel: string;
  readonly body: string | null;
  readonly decryptError?: EnvelopeErrorCode;
};

/**
 * Infer the card badge from the proposal shape. Auto-accepted proposals
 * (committed by a trusted-folder rule, surfaced only in History) get a
 * distinct badge so the user can see which writes bypassed review. New
 * proposals have no target (the agent is creating a note); edits target an
 * existing note. Delete proposals aren't expressible in the v1 mock shape —
 * when they land they'll get a dedicated marker on the wire and this can
 * branch on it. Until then, edits and deletes both fall into "edit".
 */
export function badgeFor(proposal: Proposal): ProposalBadge {
  if (proposal.auto_accepted) return "auto-accepted";
  return proposal.target_note_id === null ? "new" : "edit";
}

export function decryptProposalBody(
  proposal: Proposal,
  contentKey: Uint8Array,
): { body: string } | { decryptError: EnvelopeErrorCode } {
  const ad = adForProposal(proposal.proposal_id, proposal.pairing_id);
  try {
    const plain = decryptEnvelope(proposal.body_ciphertext, contentKey, ad);
    return { body: textDecoder.decode(plain) };
  } catch (err) {
    if (err instanceof EnvelopeError) return { decryptError: err.code };
    return { decryptError: "decrypt_failed" };
  }
}

export function projectProposals(
  proposals: ReadonlyArray<Proposal>,
  pairings: ReadonlyArray<McpPairing>,
  contentKey: Uint8Array,
): ReadonlyArray<DecryptedProposal> {
  const labels = new Map(pairings.map((p) => [p.pairing_id, p.label]));
  return proposals.map((proposal) => {
    const decrypted = decryptProposalBody(proposal, contentKey);
    return {
      proposal,
      badge: badgeFor(proposal),
      pairingLabel: labels.get(proposal.pairing_id) ?? "Unknown client",
      body: "body" in decrypted ? decrypted.body : null,
      decryptError: "decryptError" in decrypted ? decrypted.decryptError : undefined,
    };
  });
}

/**
 * Filter + sort the projected list per the reviewing-surface controls.
 * Pure: no side effects, no caching — the caller wraps in a createMemo.
 */
export function applyFilters(
  items: ReadonlyArray<DecryptedProposal>,
  filter: {
    readonly sources: ReadonlySet<string>;
    readonly badges: ReadonlySet<ProposalBadge>;
    readonly sort: "newest" | "oldest" | "by_source";
  },
): ReadonlyArray<DecryptedProposal> {
  const filtered = items.filter((item) => {
    if (filter.sources.size > 0 && !filter.sources.has(item.proposal.pairing_id)) {
      return false;
    }
    if (filter.badges.size > 0 && !filter.badges.has(item.badge)) {
      return false;
    }
    return true;
  });
  const sorted = [...filtered];
  switch (filter.sort) {
    case "newest":
      sorted.sort((a, b) => b.proposal.created_at.localeCompare(a.proposal.created_at));
      break;
    case "oldest":
      sorted.sort((a, b) => a.proposal.created_at.localeCompare(b.proposal.created_at));
      break;
    case "by_source":
      sorted.sort((a, b) => {
        const cmp = a.pairingLabel.localeCompare(b.pairingLabel);
        if (cmp !== 0) return cmp;
        return b.proposal.created_at.localeCompare(a.proposal.created_at);
      });
      break;
  }
  return sorted;
}
