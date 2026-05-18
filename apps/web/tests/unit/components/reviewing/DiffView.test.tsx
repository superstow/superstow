import { render, screen } from "@solidjs/testing-library";
import { describe, expect, it } from "vitest";
import { DiffView } from "@/components/reviewing/DiffView";

describe("DiffView", () => {
  it("renders three line kinds with the correct data-kind", () => {
    render(() => <DiffView before={"a\nb\nc"} after={"a\nB\nc"} />);
    const lines = screen.getByTestId("diff-view").querySelectorAll("[data-kind]");
    const kinds = Array.from(lines).map((el) => el.getAttribute("data-kind"));
    expect(kinds).toContain("equal");
    expect(kinds).toContain("removed");
    expect(kinds).toContain("added");
  });

  it("renders all-equal when before === after", () => {
    render(() => <DiffView before={"same\ncontent"} after={"same\ncontent"} />);
    const lines = screen.getByTestId("diff-view").querySelectorAll("[data-kind]");
    const kinds = Array.from(lines).map((el) => el.getAttribute("data-kind"));
    expect(kinds.every((k) => k === "equal")).toBe(true);
  });

  it("treats empty before as all-added", () => {
    render(() => <DiffView before="" after={"x\ny"} />);
    const lines = screen.getByTestId("diff-view").querySelectorAll("[data-kind]");
    const kinds = Array.from(lines).map((el) => el.getAttribute("data-kind"));
    expect(kinds.every((k) => k === "added")).toBe(true);
    expect(kinds.length).toBe(2);
  });
});
