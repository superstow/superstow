/**
 * The confirmation before a large folder opens to agents: it says where their
 * changes will land, which for trusted depends on having paid time.
 */

import { render, screen } from "@solidjs/testing-library";
import { describe, expect, it } from "vitest";
import { ShareFolderDialog } from "@/components/chrome/ShareFolderDialog";
import { expectAddTimeOnlyOnceOpen } from "../../../support/payments";

const dialog = (directWrites?: boolean) =>
  render(() => (
    <ShareFolderDialog
      folderPath="inbox"
      noteCount={40}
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

  it("says they wait for review once paid time has ended", () => {
    dialog(false);
    expectAddTimeOnlyOnceOpen(screen.getByText(/paid time ended/).textContent);
    expect(screen.queryByText(/land straight away/)).toBeNull();
  });
});
