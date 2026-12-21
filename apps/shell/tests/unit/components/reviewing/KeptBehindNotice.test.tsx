import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Proposal } from "@/lib/api/types";

const { revoke } = vi.hoisted(() => ({ revoke: vi.fn<(id: string) => Promise<void>>() }));

vi.mock("@/lib/transport", () => ({
  transport: {
    bridges: { revoke },
    proposals: { readBody: async () => ({ body: "from the agent" }), cannotUndo: () => null },
  },
}));

import { ProposalCard } from "@/components/reviewing/ProposalCard";
import { projectProposals } from "@/lib/proposals/proposal-data";

const item = (over: Partial<Proposal>) => ({
  proposal: {
    proposal_id: "prop_1",
    target_note_id: null,
    pairing_id: "pair_desk",
    body_ciphertext: "",
    nonce: "",
    associated_data: "",
    status: "pending",
    created_at: "2026-11-05T00:00:00Z",
    resolved_at: null,
    resolution_reason_ciphertext: null,
    ...over,
  } as Proposal,
  badge: "new" as const,
  pairingLabel: "desk",
  body: "from the agent",
});

describe("the review card of a bridge kept on an old key", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    revoke.mockResolvedValue(undefined);
  });

  it("names the bridge, offers no Accept, and disconnects only on a confirmed click", async () => {
    render(() => <ProposalCard item={item({ kept_behind: true })} onAccept={() => undefined} />);
    const notice = screen.getByTestId("kept-behind");
    expect(notice).toHaveTextContent(/desk is behind/);
    expect(notice).toHaveTextContent(/server may be hiding a key change/);
    expect(screen.queryByRole("button", { name: "Accept" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Disconnect desk" }));
    expect(revoke).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    await waitFor(() => expect(revoke).toHaveBeenCalledWith("pair_desk"));
    expect(await screen.findByText(/Approve it again/)).toBeTruthy();
  });

  it("a bridge already gone is not offered again, after a reload or a refetch", () => {
    render(() => (
      <ProposalCard
        item={{ ...item({ kept_behind: true }), bridgeGone: true }}
        onAccept={() => undefined}
      />
    ));
    expect(screen.getByTestId("kept-behind")).toHaveTextContent(/Approve it again/);
    expect(screen.queryByRole("button", { name: /Disconnect/ })).toBeNull();
  });

  it("opens with a capital only for a bridge it cannot name, and names it plainly after", async () => {
    const [unknown] = await projectProposals([item({ kept_behind: true }).proposal], []);
    if (!unknown) throw new Error("not projected");
    render(() => <ProposalCard item={{ ...unknown, bridgeGone: undefined }} />);
    const text = screen.getByTestId("kept-behind").textContent ?? "";
    expect(text).toMatch(/^A bridge is behind: /);
    expect(text).toContain("hiding a key change from a bridge.");
    expect(screen.getByRole("button", { name: "Disconnect a bridge" })).toBeTruthy();
  });

  it("keeps a bridge's own name as typed, even one that reads like the stand-in", () => {
    render(() => (
      <ProposalCard item={{ ...item({ kept_behind: true }), pairingLabel: "a bridge" }} />
    ));
    expect(screen.getByTestId("kept-behind").textContent).toMatch(/^a bridge is behind: /);
  });

  it("knows a bridge is gone from the list of bridges, whether revoked or absent", async () => {
    const row = item({ kept_behind: true }).proposal;
    const pairing = (revoked_at: string | null) => ({
      bridge_id: "pair_desk",
      label: "desk",
      revoked_at,
    });
    const gone = async (pairings: ReadonlyArray<unknown>) =>
      (await projectProposals([row], pairings as never))[0]?.bridgeGone;
    expect(await gone([pairing(null)])).toBeUndefined();
    expect(await gone([pairing("2026-11-05T00:00:00Z")])).toBe(true);
    expect(await gone([])).toBe(true);
  });

  /// Two bridges on one machine share a name; the short code Settings lists
  /// them by tells them apart on the card and in the notice.
  it("names the bridge by its short code too, as Settings does", async () => {
    const pairings = [
      {
        bridge_id: "pair_desk",
        label: "bridge on box",
        fingerprint: "AAAAA-11111",
        revoked_at: null,
      },
      {
        bridge_id: "pair_other",
        label: "bridge on box",
        fingerprint: "BBBBB-22222",
        revoked_at: null,
      },
    ];
    const [projected] = await projectProposals(
      [item({ kept_behind: true }).proposal],
      pairings as never,
    );
    if (!projected) throw new Error("not projected");
    expect(projected.pairingCode).toBe("AAAAA-11111");

    render(() => <ProposalCard item={projected} onAccept={() => undefined} />);
    const card = screen.getByTestId("proposal-card");
    expect(card).toHaveTextContent("from bridge on box (AAAAA-11111)");
    expect(screen.getByTestId("kept-behind")).toHaveTextContent(
      /bridge on box \(AAAAA-11111\) is behind/,
    );
    expect(card).not.toHaveTextContent("BBBBB-22222");
    expect(
      screen.getByRole("button", { name: "Disconnect bridge on box (AAAAA-11111)" }),
    ).toBeTruthy();
  });

  it("an ordinary card says nothing and keeps Accept", () => {
    render(() => <ProposalCard item={item({})} onAccept={() => undefined} />);
    expect(screen.queryByTestId("kept-behind")).toBeNull();
    expect(screen.getByRole("button", { name: "Accept" })).toBeTruthy();
  });
});
