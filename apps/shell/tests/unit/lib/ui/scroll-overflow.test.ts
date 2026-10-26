import { describe, expect, it } from "vitest";
import { scrollEdges } from "@/lib/ui/scroll-overflow";

describe("scrollEdges", () => {
  it("has nothing hidden when the content fits", () => {
    expect(scrollEdges({ scrollLeft: 0, scrollWidth: 300, clientWidth: 300 })).toEqual({
      start: false,
      end: false,
    });
  });

  it("hides the end at the start of a long strip", () => {
    expect(scrollEdges({ scrollLeft: 0, scrollWidth: 900, clientWidth: 300 })).toEqual({
      start: false,
      end: true,
    });
  });

  it("hides both ends in the middle", () => {
    expect(scrollEdges({ scrollLeft: 200, scrollWidth: 900, clientWidth: 300 })).toEqual({
      start: true,
      end: true,
    });
  });

  it("counts a sub-pixel shortfall at the end as the end", () => {
    expect(scrollEdges({ scrollLeft: 599.5, scrollWidth: 900, clientWidth: 300 })).toEqual({
      start: true,
      end: false,
    });
  });
});
