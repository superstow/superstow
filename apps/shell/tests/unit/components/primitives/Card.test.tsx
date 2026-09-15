import { render } from "@solidjs/testing-library";
import { describe, expect, it } from "vitest";
import { Card } from "@/components/primitives/Card";

describe("Card", () => {
  it("renders children inside a div", () => {
    const { getByText } = render(() => <Card>hello</Card>);
    expect(getByText("hello")).toBeInTheDocument();
  });

  it("defaults elevation to flat", () => {
    const { getByText } = render(() => <Card>x</Card>);
    const el = getByText("x");
    expect(el).toHaveAttribute("data-elevation", "flat");
  });

  it("applies raised elevation", () => {
    const { getByText } = render(() => <Card elevation="raised">x</Card>);
    const el = getByText("x");
    expect(el).toHaveAttribute("data-elevation", "raised");
  });
});
