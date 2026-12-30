import { fireEvent, render, screen } from "@solidjs/testing-library";
import { describe, expect, it } from "vitest";
import { ProposalHint } from "@/components/reviewing/ProposalHint";

describe("ProposalHint — stale_read", () => {
  it("attaches data-kind for visual + test discrimination", () => {
    render(() => (
      <ProposalHint hint={{ kind: "stale_read", note_id: "note-002", note_path: "a/b" }} />
    ));
    expect(screen.getByTestId("proposal-hint")).toHaveAttribute("data-kind", "stale_read");
  });

  it("renders the changed paragraph + note path", () => {
    render(() => (
      <ProposalHint
        hint={{
          kind: "stale_read",
          note_id: "note-002",
          note_path: "decisions/mock-layer",
          changed_paragraph_id: "para-007",
        }}
      />
    ));
    expect(screen.getByText(/Note changed since the agent read it/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Note changed since the agent read it/ }));
    expect(screen.getByText("para-007")).toBeInTheDocument();
    expect(screen.getByText("decisions/mock-layer")).toBeInTheDocument();
  });

  /// The stale-read derivation is whole-note, not paragraph-level: the engine
  /// compares the snapshot the agent read against the note's current head,
  /// so there is no paragraph to name. The absent field is the signal.
  it("says the proposal was written against an older version when no paragraph is named", () => {
    render(() => (
      <ProposalHint
        hint={{
          kind: "stale_read",
          note_id: "note-002",
          note_path: "decisions/mock-layer",
        }}
      />
    ));
    expect(screen.getByText(/Note changed since the agent read it/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Note changed since the agent read it/ }));
    expect(screen.getByText(/Written against an older version/)).toBeInTheDocument();
    expect(screen.getByText("decisions/mock-layer")).toBeInTheDocument();
    // The paragraph sentence must not leak an empty placeholder.
    expect(screen.queryByText(/^Paragraph/)).not.toBeInTheDocument();
  });
});

describe("ProposalHint - a move whose note moved", () => {
  it("names both places, and nothing about its text", () => {
    const hint = { kind: "stale_read", note_id: "n", note_path: "a/b", now_at: "c/d" } as const;
    render(() => <ProposalHint hint={hint} />);
    fireEvent.click(screen.getByRole("button", { name: /gave another place/ }));
    expect(screen.getByText("a/b")).toBeInTheDocument();
    expect(screen.getByText("c/d")).toBeInTheDocument();
    expect(screen.queryByText(/older version/)).toBeNull();
  });
});

describe("ProposalHint — refs_deleted", () => {
  it("renders the deleted-note path list", () => {
    render(() => (
      <ProposalHint
        hint={{
          kind: "refs_deleted",
          deleted_note_paths: ["captures/2026-04-01", "captures/2026-04-15"],
        }}
      />
    ));
    expect(screen.getByText(/References deleted notes/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /References deleted notes/ }));
    expect(screen.getByText("captures/2026-04-01")).toBeInTheDocument();
    expect(screen.getByText("captures/2026-04-15")).toBeInTheDocument();
  });
});
