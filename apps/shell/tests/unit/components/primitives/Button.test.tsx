import { render } from "@solidjs/testing-library";
import { describe, expect, it } from "vitest";
import { Button } from "@/components/primitives/Button";

describe("Button", () => {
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
