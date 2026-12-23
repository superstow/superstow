import { render, screen } from "@solidjs/testing-library";
import { describe, expect, it } from "vitest";
import { LandedOutsideCard } from "@/components/reviewing/LandedOutsideCard";
import type { NoteMetadata } from "@/lib/api/types";

const note: NoteMetadata = {
  note_id: "note_landed01",
  path: "journal/2026-10-29",
  frontmatter: {},
  structure: null,
  created_at: "2026-11-05T00:00:00Z",
  updated_at: "2026-11-05T00:00:00Z",
  deleted_at: null,
  origin: { pairing_id: "pair_desk" },
  kept_behind: true,
};

const renderCard = (props: { pairingLabel: string; bridgeUnknown?: boolean }) =>
  render(() => (
    <LandedOutsideCard note={note} onKeep={() => undefined} onRemove={() => undefined} {...props} />
  ));

describe("the landed card of a bridge kept on an old key", () => {
  it("opens with a capital only for a bridge it cannot name, and names it plainly after", () => {
    renderCard({ pairingLabel: "a bridge", bridgeUnknown: true });
    const text = screen.getByTestId("kept-behind").textContent ?? "";
    expect(text).toMatch(/^A bridge is behind: /);
    expect(text).toContain("hiding a key change from a bridge.");
    expect(screen.getByTestId("landed-outside-card").textContent).toContain("froma bridge");
  });

  it("keeps a bridge's own name as typed, even one that reads like the stand-in", () => {
    renderCard({ pairingLabel: "a bridge" });
    expect(screen.getByTestId("kept-behind").textContent).toMatch(/^a bridge is behind: /);
  });
});

describe("where the landed card says the note is", () => {
  it("says Unfiled for a note filed with no path, where the note list shows it", () => {
    render(() => (
      <LandedOutsideCard
        note={{ ...note, path: null }}
        pairingLabel="Claude Code"
        onKeep={() => undefined}
        onRemove={() => undefined}
      />
    ));
    expect(screen.getByTestId("landed-outside-path").textContent).toBe("Unfiled");
  });
});
