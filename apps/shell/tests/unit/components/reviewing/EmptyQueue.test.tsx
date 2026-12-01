import { render, screen } from "@solidjs/testing-library";
import { describe, expect, it } from "vitest";
import { EmptyQueue } from "@/components/reviewing/EmptyQueue";

describe("the empty review queue", () => {
  it("speaks of agents, as the rest of the app does", () => {
    render(() => <EmptyQueue />);
    expect(screen.getByTestId("empty-queue").textContent).toContain(
      "No proposals waiting on you. When an agent proposes a write, it'll appear here for review.",
    );
    expect(screen.getByTestId("empty-queue").textContent).not.toMatch(/paired|client/i);
  });
});
