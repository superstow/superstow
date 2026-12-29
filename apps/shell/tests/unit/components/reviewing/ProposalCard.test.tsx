import { render, screen } from "@solidjs/testing-library";
import { describe, expect, it } from "vitest";
import { ProposalCard } from "@/components/reviewing/ProposalCard";
import type { Proposal } from "@/lib/api/types";
import type { DecryptedProposal } from "@/lib/proposals/proposal-data";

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
          { key: "ti\u200Btle", from: "a\u00A0b", to: ["x\u202Ey", 'b\u0007"\\'] },
          { key: "tags", from: ["a, b"], to: ["a", "b"] },
        ],
      }),
    });
    render(() => <ProposalCard item={item} />);
    const [status, stale, hidden, list] = screen.getAllByTestId("frontmatter-change");
    // Plain text only: the arrow is an icon, read out as "to".
    expect(status).toHaveTextContent("status:drafttodone");
    expect(stale).toHaveTextContent("stale:truetoremoved");
    // Characters that show as nothing, or turn text around, show as marks.
    expect(hidden).toHaveTextContent('tiZWSPtle:aNBSPbto["xRLOy", "bU+0007\\"\\\\"]');
    // One item with a comma in it is not two items.
    expect(list).toHaveTextContent('tags:["a, b"]to["a", "b"]');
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

  it("renders the model in the meta row", () => {
    render(() => <ProposalCard item={makeItem({ proposal: makeProposal({ model: "m" }) })} />);
    expect(screen.getByText("m")).toBeInTheDocument();
  });

  // The card leads with the note's name, not the body run together, and keeps
  // the body's line breaks in a short excerpt under it.
  it.each([
    {
      name: "a path",
      path: "travel/Note ten",
      body: "Day one\nDay two",
      title: "Note ten",
      excerpt: "Day one\nDay two",
    },
    {
      name: "a heading",
      path: null,
      body: "# Plan\n\nStep one\nStep two",
      title: "Plan",
      excerpt: "Step one\nStep two",
    },
    { name: "one line", path: null, body: "Hello world", title: "Hello world", excerpt: null },
  ])("names the note and shows an excerpt ($name)", ({ path, body, title, excerpt }) => {
    const item = makeItem({
      body,
      pairingLabel: "Claude Code (dev)",
      proposal: makeProposal(path ? { path } : {}),
    });
    render(() => <ProposalCard item={item} />);
    expect(screen.getByRole("heading", { name: title })).toBeInTheDocument();
    if (excerpt) {
      const shown = screen.getByText((_, el) => el?.tagName === "P" && el.textContent === excerpt);
      expect(shown).toHaveClass("whitespace-pre-line");
    }
    expect(screen.getByText("Claude Code (dev)")).toBeInTheDocument();
  });

  it("shows hidden and direction characters in the agent's words as marks", () => {
    const proposal = makeProposal({
      path: "in\u202Ebox/dm.md",
      summary: "sum\u200Bmary",
      model: "mo\u2066del",
    });
    render(() => (
      <ProposalCard item={makeItem({ body: "pay \u202E001 dollars\nnext line", proposal })} />
    ));
    // A line break in the body is the body's own; it is not marked.
    expect(screen.getByText(/^pay/)).toHaveTextContent("pay RLO001 dollars next line");
    expect(screen.getByTestId("proposal-destination")).toHaveTextContent("inRLObox/dm.md");
    expect(screen.getByText(/^sum/)).toHaveTextContent("sumZWSPmary");
    expect(screen.getByText(/^mo/)).toHaveTextContent("moLRIdel");
  });

  it("marks an excerpt or path whose words may show out of saved order", () => {
    const proposal = makeProposal({ path: "notes/\u05D0\u05D1/12-x" });
    render(() => <ProposalCard item={makeItem({ body: "pay \u05D0 100 \u05D1 200", proposal })} />);
    expect(screen.getByText(/^pay/).querySelector("[data-bidi]")).not.toBeNull();
    expect(screen.getByTestId("proposal-destination").querySelector("[data-bidi]")).not.toBeNull();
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

  it("offers Undo for an auto-accepted edit in the read-only history view", () => {
    const undone: string[] = [];
    const item = makeItem({
      badge: "auto-accepted",
      proposal: makeProposal({
        proposal_id: "prop-auto-9",
        target_note_id: "note-002",
        auto_accepted: true,
      }),
    });
    render(() => <ProposalCard item={item} mode="readonly" onUndo={(id) => undone.push(id)} />);
    const undo = screen.getByRole("button", { name: /undo/i });
    undo.click();
    expect(undone).toEqual(["prop-auto-9"]);
  });

  // The server refuses both: one had its ten seconds, and the other is a note
  // of the person's own now, removed by deleting it.
  it.each([
    {
      what: "an edit the person accepted",
      badge: "edit",
      target_note_id: "note-002",
      auto_accepted: false,
    },
    {
      what: "a new note filed without review",
      badge: "auto-accepted",
      target_note_id: null,
      auto_accepted: true,
    },
  ] as const)("does not offer Undo in history for $what", ({
    badge,
    target_note_id,
    auto_accepted,
  }) => {
    const item = makeItem({
      badge,
      proposal: makeProposal({ status: "accepted", target_note_id, auto_accepted }),
    });
    render(() => <ProposalCard item={item} mode="readonly" onUndo={() => {}} />);
    expect(screen.queryByRole("button", { name: /undo/i })).toBeNull();
  });

  // History says how each one ended, in the buttons' words, and when it was
  // decided rather than when it was proposed.
  it.each([
    { status: "accepted", outcome: "Accepted" },
    { status: "dismissed", outcome: "Discarded" },
    { status: "rejected", outcome: "Declined: its folder is private" },
  ] as const)("says a $status proposal's outcome and when it was decided", ({
    status,
    outcome,
  }) => {
    const item = makeItem({
      proposal: makeProposal({
        status,
        created_at: new Date(Date.now() - 3 * 86_400_000).toISOString(),
        resolved_at: new Date(Date.now() - 2 * 3_600_000).toISOString(),
      }),
    });
    render(() => <ProposalCard item={item} mode="readonly" />);
    expect(screen.getByTestId("proposal-outcome")).toHaveTextContent(`${outcome} 2 hours ago`);
    expect(screen.queryByText(/3 days ago/)).toBeNull();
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

  it("says Unfiled when a new note names no destination", () => {
    render(() => (
      <ProposalCard
        item={makeItem({ badge: "new", proposal: makeProposal({ target_note_id: null }) })}
      />
    ));
    // Blank would read as "unknown"; a note with no path is in Unfiled.
    expect(screen.getByTestId("proposal-destination")).toHaveTextContent("Unfiled");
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
