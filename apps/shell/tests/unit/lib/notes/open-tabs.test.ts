import { describe, expect, it } from "vitest";
import { closeTab, MAX_TABS, openTab, pruneTabs } from "@/lib/notes/open-tabs";

describe("openTab", () => {
  it("leaves an open tab where it is", () => {
    const tabs = ["a", "b"];
    expect(openTab(tabs, "a", "b")).toBe(tabs);
  });

  it("opens beside the active tab", () => {
    expect(openTab(["a", "b", "c"], "x", "a")).toEqual(["a", "x", "b", "c"]);
  });

  it("opens at the end with nothing active", () => {
    expect(openTab(["a"], "x", null)).toEqual(["a", "x"]);
  });

  it("closes the oldest tab that is not in use past the cap", () => {
    const full = Array.from({ length: MAX_TABS }, (_, i) => `t${i}`);
    const next = openTab(full, "new", "t0");
    expect(next).toHaveLength(MAX_TABS);
    expect(next).toContain("t0");
    expect(next).toContain("new");
    expect(next).not.toContain("t1");
  });
});

describe("closeTab", () => {
  it("moves to the right-hand neighbour", () => {
    expect(closeTab(["a", "b", "c"], "b")).toEqual({ tabs: ["a", "c"], next: "c" });
  });

  it("falls back to the left at the end", () => {
    expect(closeTab(["a", "b"], "b")).toEqual({ tabs: ["a"], next: "a" });
  });

  it("has nothing to show after the last tab", () => {
    expect(closeTab(["a"], "a")).toEqual({ tabs: [], next: null });
  });

  it("ignores a tab that is not open", () => {
    const tabs = ["a"];
    expect(closeTab(tabs, "z")).toEqual({ tabs, next: null });
  });
});

describe("pruneTabs", () => {
  it("drops notes that are gone but keeps the one on screen", () => {
    expect(pruneTabs(["a", "gone", "new"], (id) => id === "a", "new")).toEqual(["a", "new"]);
  });

  it("returns the same list when nothing changes", () => {
    const tabs = ["a"];
    expect(pruneTabs(tabs, () => true, null)).toBe(tabs);
  });
});
