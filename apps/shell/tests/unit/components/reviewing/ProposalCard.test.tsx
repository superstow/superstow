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

  it("shows an edit's frontmatter changes, so a queue accept is not blind to them", () => {
    const item = makeItem({
      badge: "edit",
      proposal: makeProposal({
        target_note_id: "note-002",
        frontmatter_changes: [
          { key: "status", from: "draft", to: "done" },
          { key: "stale", from: true },
        ],
      }),
    });
    render(() => <ProposalCard item={item} />);
    const [status, stale] = screen.getAllByTestId("frontmatter-change");
    // Plain text only: the arrow is an icon, read out as "to".
    expect(status).toHaveTextContent("status:drafttodone");
    expect(stale).toHaveTextContent("stale:truetoremoved");
    expect(status?.querySelector(".i-iconoir-arrow-right")).toHaveAttribute("aria-hidden", "true");
  });

  it("wraps a long unbroken frontmatter value instead of clipping it", () => {
    const url = `https://example.com/${"a".repeat(400)}`;
    const item = makeItem({
      badge: "edit",
      proposal: makeProposal({
        target_note_id: "note-002",
        frontmatter_changes: [{ key: "source", from: url, to: `${url}b` }],
      }),
    });
    render(() => <ProposalCard item={item} />);
    const change = screen.getByTestId("frontmatter-change");
    for (const value of [screen.getByText(url), screen.getByText(`${url}b`)]) {
      expect(change).toContainElement(value);
      expect(value).toHaveClass("min-w-0", "[overflow-wrap:anywhere]");
    }
  });

  it("renders the model and a shortened session id in the meta row", () => {
    const item = makeItem({
      proposal: makeProposal({
        model: "claude-opus-4.8",
        session_id: "b81d5c93-2f6a-4c07-8ab4-1e2d3c4b5a69",
      }),
    });
    render(() => <ProposalCard item={item} />);
    expect(screen.getByText("claude-opus-4.8")).toBeInTheDocument();
    // Shortened for display; the full opaque id never reaches the meta row.
    expect(screen.getByText("b81d5c93")).toBeInTheDocument();
    expect(screen.queryByText(/b81d5c93-2f6a/)).not.toBeInTheDocument();
  });

  it("renders no session id when the proposal carries none", () => {
    render(() => <ProposalCard item={makeItem({ proposal: makeProposal({ model: "m" }) })} />);
    expect(screen.getByText("m")).toBeInTheDocument();
    expect(screen.queryByText(/b81d5c93/)).not.toBeInTheDocument();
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

  it("renders the auto-accepted badge for trusted-folder writes", () => {
    const item = makeItem({
      badge: "auto-accepted",
      proposal: makeProposal({
        target_note_id: "note-002",
        status: "accepted",
        auto_accepted: true,
      }),
    });
    render(() => <ProposalCard item={item} mode="readonly" />);
    expect(screen.getByText(/auto-accepted \(trusted\)/i)).toHaveAttribute(
      "data-badge",
      "auto-accepted",
    );
  });

  it("offers Undo for an auto-accepted item in the read-only history view", () => {
    const undone: string[] = [];
    const item = makeItem({
      badge: "auto-accepted",
      proposal: makeProposal({ proposal_id: "prop-auto-9", auto_accepted: true }),
    });
    render(() => <ProposalCard item={item} mode="readonly" onUndo={(id) => undone.push(id)} />);
    const undo = screen.getByRole("button", { name: /undo/i });
    undo.click();
    expect(undone).toEqual(["prop-auto-9"]);
  });

  it("does not offer Undo for a normally-resolved history item", () => {
    const item = makeItem({
      badge: "edit",
      proposal: makeProposal({ status: "accepted", auto_accepted: false }),
    });
    render(() => <ProposalCard item={item} mode="readonly" onUndo={() => {}} />);
    expect(screen.queryByRole("button", { name: /undo/i })).toBeNull();
  });

  it("shows a new note's destination, so the queue can be triaged", () => {
    // Two proposals with the same title are the same card until you can see
    // which folder each is aimed at.
    render(() => (
      <ProposalCard
        item={makeItem({
          badge: "new",
          proposal: makeProposal({ target_note_id: null, path: "captures/inbox-item" }),
        })}
      />
    ));
    expect(screen.getByTestId("proposal-destination")).toHaveTextContent("captures/inbox-item");
  });

  it("says vault root when a new note names no destination", () => {
    render(() => (
      <ProposalCard
        item={makeItem({ badge: "new", proposal: makeProposal({ target_note_id: null }) })}
      />
    ));
    // Blank would read as "unknown"; the root IS where it lands.
    expect(screen.getByTestId("proposal-destination")).toHaveTextContent("vault root");
  });

  it("shows no destination on an edit, which lands wherever its target lives", () => {
    render(() => (
      <ProposalCard
        item={makeItem({ badge: "edit", proposal: makeProposal({ target_note_id: "note-001" }) })}
      />
    ));
    expect(screen.queryByTestId("proposal-destination")).toBeNull();
  });
});
