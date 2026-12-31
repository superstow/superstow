/**
 * The confirmation before a large folder opens to agents: it says where their
 * changes will land, which for trusted depends on having paid time.
 */

import { render, screen } from "@solidjs/testing-library";
import { describe, expect, it } from "vitest";
import { ShareFolderDialog } from "@/components/chrome/ShareFolderDialog";
import { expectAddTimeOnlyOnceOpen } from "../../../support/payments";

const dialog = (directWrites?: boolean, staying = 0) =>
  render(() => (
    <ShareFolderDialog
      folderPath="inbox"
      noteCount={40}
      staying={staying}
      level="trusted"
      directWrites={directWrites}
      onConfirm={() => {}}
      onCancel={() => {}}
    />
  ));

describe("ShareFolderDialog", () => {
  it("says trusted changes land straight away", () => {
    dialog();
    expect(screen.getByText(/land straight away/)).toBeInTheDocument();
  });

  it.each([
    [0, null],
    [1, "1 private note stays private."],
    [3, "3 private notes stay private."],
  ])("with %i notes staying private, says so", (staying, said) => {
    dialog(undefined, staying);
    const text = screen.getByRole("dialog").textContent;
    if (said) expect(text).toContain(said);
    else expect(text).not.toMatch(/stays? private/);
  });

  it("says they wait for review once paid time has ended", () => {
    dialog(false);
    expectAddTimeOnlyOnceOpen(screen.getByText(/paid time ended/).textContent);
    expect(screen.queryByText(/land straight away/)).toBeNull();
  });
});
