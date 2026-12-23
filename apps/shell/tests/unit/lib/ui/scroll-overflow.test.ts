import { describe, expect, it } from "vitest";
import { scrollEdges, scrollToShow } from "@/lib/ui/scroll-overflow";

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

describe("scrollToShow", () => {
  // A strip from 100 to 500 on screen, with 32px faded at an end with more.
  const strip = { left: 100, right: 500 };
  it.each([
    { name: "already clear of both fades", tab: { left: 200, right: 300 }, by: 0 },
    { name: "past the end", tab: { left: 520, right: 620 }, by: 152 },
    { name: "under the end's fade", tab: { left: 400, right: 490 }, by: 22 },
    { name: "before the start", tab: { left: 20, right: 120 }, by: -112 },
    { name: "under the start's fade", tab: { left: 110, right: 200 }, by: -22 },
    { name: "wider than the clear part, start first", tab: { left: 450, right: 900 }, by: 318 },
  ])("scrolls a tab $name into the clear part of the strip", ({ tab, by }) => {
    expect(scrollToShow(strip, tab, 32)).toBe(by);
  });
});
