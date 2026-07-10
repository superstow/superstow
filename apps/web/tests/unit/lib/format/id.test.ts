import { describe, expect, it } from "vitest";
import { shortSessionId } from "@/lib/format/id";

describe("shortSessionId", () => {
  it("shortens a long opaque id to a stable prefix", () => {
    expect(shortSessionId("a4f1e0c2-7d3b-4e19-9c05-3f9a2b1c8e7d")).toBe("a4f1e0c2");
  });

  it("passes an already-short id through unchanged", () => {
    expect(shortSessionId("run-7f3")).toBe("run-7f3");
    expect(shortSessionId("")).toBe("");
  });

  it("is deterministic, so ids from one run keep grouping together", () => {
    const id = "b81d5c93-2f6a-4c07-8ab4-1e2d3c4b5a69";
    expect(shortSessionId(id)).toBe(shortSessionId(id));
  });
});
