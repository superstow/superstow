import { render } from "@solidjs/testing-library";
import { describe, expect, it } from "vitest";
import { Divider } from "@/components/primitives/Divider";

describe("Divider", () => {
  it("renders an hr element with default weight", () => {
    const { container } = render(() => <Divider />);
    const hr = container.querySelector("hr");
    expect(hr).toBeTruthy();
    expect(hr).toHaveAttribute("data-weight", "default");
  });

  it("applies explicit weight", () => {
    const { container } = render(() => <Divider weight="strong" />);
    const hr = container.querySelector("hr");
    expect(hr).toHaveAttribute("data-weight", "strong");
  });
});
