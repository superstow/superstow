import { render } from "@solidjs/testing-library";
import { describe, expect, it } from "vitest";
import { Eyebrow } from "@/components/primitives/Eyebrow";

describe("Eyebrow", () => {
  it("renders children", () => {
    const { getByText } = render(() => <Eyebrow>Section</Eyebrow>);
    expect(getByText("Section")).toBeInTheDocument();
  });

  it("renders as a span", () => {
    const { getByText } = render(() => <Eyebrow>x</Eyebrow>);
    expect(getByText("x").tagName).toBe("SPAN");
  });
});
