/**
 * The notes a delete would leave with a dangling link: a line saying so, then
 * one row per note. Nothing at all when there are none.
 */

import { render, screen } from "@solidjs/testing-library";
import { describe, expect, it } from "vitest";
import { ReferrerList } from "@/components/primitives/ReferrerList";

describe("ReferrerList", () => {
  it("renders nothing when no note refers in", () => {
    const { container } = render(() => <ReferrerList lead="Left dangling:" referrers={[]} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("leads with its line, then lists each note by name", () => {
    render(() => (
      <ReferrerList lead="2 notes will dangle:" referrers={[{ name: "alpha" }, { name: "beta" }]} />
    ));
    expect(screen.getByText("2 notes will dangle:")).toBeInTheDocument();
    const items = screen.getAllByRole("listitem");
    expect(items.map((li) => li.textContent?.trim())).toEqual(["alpha", "beta"]);
  });
});
