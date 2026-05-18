import { render, screen } from "@solidjs/testing-library";
import { describe, expect, it } from "vitest";
import { ProposalCard } from "@/components/reviewing/ProposalCard";
import type { DecryptedProposal } from "@/components/reviewing/proposal-data";
import type { Proposal } from "@/lib/api/types";

function makeProposal(overrides: Partial<Proposal> = {}): Proposal {
  return {
    proposal_id: "prop-test-001",
    target_note_id: null,
    pairing_id: "pair-001",
    body_ciphertext: "ignored-in-this-test",
    nonce: "",
    associated_data: "",
    status: "pending",
    created_at: new Date(Date.now() - 60_000).toISOString(),
    resolved_at: null,
    resolution_reason_ciphertext: null,
    ...overrides,
  };
}

function makeItem(overrides: Partial<DecryptedProposal> = {}): DecryptedProposal {
  return {
    proposal: makeProposal(),
    badge: "new",
    pairingLabel: "Claude Code (dev)",
    body: "A short summary line",
    decryptError: undefined,
    ...overrides,
  };
}

describe("ProposalCard", () => {
  it("renders the new-note badge for proposals without a target", () => {
    render(() => <ProposalCard item={makeItem({ badge: "new" })} />);
    const badge = screen.getByText(/new note/i);
    expect(badge).toBeInTheDocument();
    expect(badge).toHaveAttribute("data-badge", "new");
  });

  it("renders the edit badge and target note id when present", () => {
    const item = makeItem({
      badge: "edit",
      proposal: makeProposal({ target_note_id: "note-002" }),
    });
    render(() => <ProposalCard item={item} />);
    expect(screen.getByText(/^edit$/i)).toHaveAttribute("data-badge", "edit");
    expect(screen.getByText(/note-002/)).toBeInTheDocument();
  });

  it("renders the body and pairing label", () => {
    render(() => (
      <ProposalCard item={makeItem({ body: "Hello world", pairingLabel: "Claude Code (dev)" })} />
    ));
    expect(screen.getByText("Hello world")).toBeInTheDocument();
    expect(screen.getByText("Claude Code (dev)")).toBeInTheDocument();
  });

  it("surfaces an alert when decryption failed", () => {
    render(() => <ProposalCard item={makeItem({ body: null, decryptError: "ad_mismatch" })} />);
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent(/ad_mismatch/);
  });
});
