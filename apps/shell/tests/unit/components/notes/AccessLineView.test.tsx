/**
 * The note's access line: its tooltip says what the level does for this
 * account, so a trusted note doesn't promise direct writes after paid time ends.
 */

import { render, screen } from "@solidjs/testing-library";
import { describe, expect, it } from "vitest";
import { AccessLineView } from "@/components/notes/AccessLineView";
import type { AccessMarkSpec } from "@/lib/folders/access-levels";
import { expectAddTimeOnlyOnceOpen } from "../../../support/payments";

const mark = (level: AccessMarkSpec["level"]): AccessMarkSpec => ({
  level,
  inherited: false,
  where: "set here",
  label: level,
});

describe("AccessLineView", () => {
  it("says a trusted note's changes land straight away", () => {
    render(() => <AccessLineView mark={mark("trusted")} />);
    expect(screen.getByTestId("note-access").title).toMatch(/land straight away/);
  });

  it("says they wait once paid time has ended", () => {
    render(() => <AccessLineView mark={mark("trusted")} lapsed />);
    const { title } = screen.getByTestId("note-access");
    expect(title).toMatch(/paid time ended/);
    expectAddTimeOnlyOnceOpen(title);
    expect(title).not.toMatch(/land straight away/);
  });

  it("leaves a shared note's wording alone", () => {
    render(() => <AccessLineView mark={mark("shared")} lapsed />);
    expect(screen.getByTestId("note-access").title).toMatch(/propose changes/);
  });
});
