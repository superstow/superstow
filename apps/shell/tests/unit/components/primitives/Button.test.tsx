import { render } from "@solidjs/testing-library";
import { describe, expect, it } from "vitest";
import { Button } from "@/components/primitives/Button";

describe("Button", () => {
  it("renders children", () => {
    const { getByRole } = render(() => <Button>Save</Button>);
    expect(getByRole("button")).toHaveTextContent("Save");
  });

  it("defaults to variant=primary, size=md", () => {
    const { getByRole } = render(() => <Button>x</Button>);
    const btn = getByRole("button");
    expect(btn).toHaveAttribute("data-variant", "primary");
    expect(btn).toHaveAttribute("data-size", "md");
  });

  it("applies variant and size", () => {
    const { getByRole } = render(() => (
      <Button variant="danger" size="lg">
        x
      </Button>
    ));
    const btn = getByRole("button");
    expect(btn).toHaveAttribute("data-variant", "danger");
    expect(btn).toHaveAttribute("data-size", "lg");
  });

  it("forwards disabled and onClick", () => {
    let clicked = false;
    const { getByRole } = render(() => (
      <Button disabled onClick={() => (clicked = true)}>
        x
      </Button>
    ));
    const btn = getByRole("button") as HTMLButtonElement;
    btn.click();
    expect(clicked).toBe(false);
    expect(btn.disabled).toBe(true);
  });
});
