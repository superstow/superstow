import { describe, expect, it } from "vitest";
import { closeTab, MAX_TABS, openTab, pruneTabs, stepTab } from "@/lib/notes/open-tabs";
import { transport } from "@/lib/transport";
import { unlockForTest } from "../../../support/unlock";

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

describe("stepTab", () => {
  it("moves to the neighbour and wraps at either end", () => {
    expect(stepTab(["a", "b", "c"], "b", 1)).toBe("c");
    expect(stepTab(["a", "b", "c"], "c", 1)).toBe("a");
    expect(stepTab(["a", "b", "c"], "a", -1)).toBe("c");
  });

  it("starts from an end when no tab is showing", () => {
    expect(stepTab(["a", "b"], null, 1)).toBe("a");
    expect(stepTab(["a", "b"], "elsewhere", -1)).toBe("b");
  });

  it("has nowhere to go with no tabs", () => {
    expect(stepTab([], null, 1)).toBeNull();
  });
});

describe("stored tabs", () => {
  it("keeps only note-shaped ids, once each, up to the limit", async () => {
    const { getOpenTabs } = await import("@/lib/theme");
    await unlockForTest();
    const many = Array.from({ length: MAX_TABS + 3 }, (_, i) => `note_${i}`);
    localStorage.setItem(
      "mv-ui",
      JSON.stringify({
        openTabsBySlot: {
          [transport.localPrefs.slot() as string]: ["a/../settings", 7, "note_0", ...many, ""],
        },
      }),
    );
    const tabs = getOpenTabs();
    expect(tabs).not.toContain("a/../settings");
    expect(tabs[0]).toBe("note_0");
    expect(new Set(tabs).size).toBe(tabs.length);
    expect(tabs).toHaveLength(MAX_TABS);
    localStorage.removeItem("mv-ui");
  });
});
