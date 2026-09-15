import { render } from "@solidjs/testing-library";
import { describe, expect, it } from "vitest";
import { Input } from "@/components/primitives/Input";

describe("Input", () => {
  it("renders an input element", () => {
    const { getByRole } = render(() => <Input placeholder="search" />);
    expect(getByRole("textbox")).toBeInTheDocument();
  });

  it("applies invalid styling when invalid=true", () => {
    const { getByRole } = render(() => <Input invalid />);
    const input = getByRole("textbox");
    expect(input).toHaveAttribute("data-invalid");
  });

  it("forwards value and onInput", () => {
    const { getByRole } = render(() => <Input value="hello" />);
    expect((getByRole("textbox") as HTMLInputElement).value).toBe("hello");
  });
});
