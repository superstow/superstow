import { describe, expect, it } from "vitest";
import {
  copyPath,
  firstFreePath,
  isInSubtree,
  isUnderPath,
  leafName,
  moveNotePath,
  parentFolder,
  rewriteDescendantPath,
  TakenPaths,
  withAncestors,
} from "@/lib/notes/paths";

describe("isUnderPath", () => {
  it("matches the prefix exactly and as a path boundary", () => {
    expect(isUnderPath("captures", "captures")).toBe(true);
    expect(isUnderPath("captures/2026-05-16", "captures")).toBe(true);
    expect(isUnderPath("captures-team", "captures")).toBe(false);
    expect(isUnderPath(null, "captures")).toBe(false);
  });
});

describe("parentFolder / leafName", () => {
  it("splits a path into parent and leaf", () => {
    expect(parentFolder("captures/2026-05-16")).toBe("captures");
    expect(parentFolder("captures")).toBeNull();
    expect(parentFolder(null)).toBeNull();
    expect(leafName("captures/2026-05-16")).toBe("2026-05-16");
    expect(leafName("captures")).toBe("captures");
  });
});

describe("moveNotePath", () => {
  it("rewrites a note onto a target folder, preserving the leaf", () => {
    expect(moveNotePath("captures/2026-05-16", "decisions")).toBe("decisions/2026-05-16");
  });

  it("drops to root (unfile) by keeping the leaf name only", () => {
    expect(moveNotePath("captures/2026-05-16", null)).toBe("2026-05-16");
  });

  it("leaves an already-unfiled note unfiled when dropped to root", () => {
    expect(moveNotePath(null, null)).toBeNull();
    expect(moveNotePath(null, "decisions")).toBeNull();
  });

  it("is a no-op when the note is already under the target", () => {
    expect(moveNotePath("decisions/mock-layer", "decisions")).toBe("decisions/mock-layer");
  });
});

describe("rewriteDescendantPath", () => {
  it("rewrites a direct child's prefix", () => {
    expect(rewriteDescendantPath("old/sub/a", "old", "new")).toBe("new/sub/a");
  });

  it("rewrites the folder's own path to the new prefix", () => {
    expect(rewriteDescendantPath("old", "old", "new")).toBe("new");
  });

  it("preserves the suffix verbatim, including further nesting", () => {
    expect(rewriteDescendantPath("old/a/b/c", "old", "new/x")).toBe("new/x/a/b/c");
  });

  it("unfiles (bare leaf) when the new prefix is empty and the note is a direct child", () => {
    expect(rewriteDescendantPath("old/a", "old", "")).toBe("a");
  });

  it("unfiles the folder's own path when moved to an empty prefix", () => {
    expect(rewriteDescendantPath("old", "old", "")).toBeNull();
  });

  it("leaves a note outside the prefix unchanged", () => {
    expect(rewriteDescendantPath("other/a", "old", "new")).toBe("other/a");
    expect(rewriteDescendantPath("old-sibling/a", "old", "new")).toBe("old-sibling/a");
  });

  it("leaves an unfiled note unfiled", () => {
    expect(rewriteDescendantPath(null, "old", "new")).toBeNull();
  });

  it("throws when oldPrefix is empty (a move must name the source folder)", () => {
    expect(() => rewriteDescendantPath("a", "", "new")).toThrow();
  });
});

describe("isInSubtree", () => {
  it("blocks dropping a folder onto itself", () => {
    expect(isInSubtree("old", "old")).toBe(true);
  });

  it("blocks dropping a folder into one of its own descendants", () => {
    expect(isInSubtree("old", "old/child")).toBe(true);
    expect(isInSubtree("old", "old/child/grandchild")).toBe(true);
  });

  it("allows dropping onto an unrelated folder", () => {
    expect(isInSubtree("old", "new")).toBe(false);
    expect(isInSubtree("old", "old-sibling")).toBe(false);
  });

  it("allows dropping onto root (null is never a subtree)", () => {
    expect(isInSubtree("old", null)).toBe(false);
    expect(isInSubtree("old/child", null)).toBe(false);
  });
});

describe("copyPath", () => {
  it("names the first copy plainly", () => {
    expect(copyPath("a/plan", new TakenPaths(["a/plan"]))).toBe("a/plan copy");
  });

  it("numbers a copy whose plain name is taken, like a file manager", () => {
    expect(copyPath("a/plan", new TakenPaths(["a/plan", "a/plan copy"]))).toBe("a/plan copy 2");
    expect(copyPath("a/plan", new TakenPaths(["a/plan copy", "a/plan copy 2"]))).toBe(
      "a/plan copy 3",
    );
  });
});

describe("firstFreePath", () => {
  it("keeps a free path as it is", () => {
    expect(firstFreePath("a/Plan", new TakenPaths(["a/other"]))).toBe("a/Plan");
  });

  it("counts a path taken whatever its case, the way links match it", () => {
    expect(firstFreePath("a/Plan", new TakenPaths(["a/plan"]))).toBe("a/Plan 2");
    expect(firstFreePath("a/Plan", new TakenPaths(["A/PLAN", "a/plan 2"]))).toBe("a/Plan 3");
  });

  it("names a copy past a taken copy of another case", () => {
    expect(copyPath("a/plan", new TakenPaths(["a/plan", "a/Plan Copy"]))).toBe("a/plan copy 2");
  });
});

describe("withAncestors", () => {
  it("holds every path and every folder above one", () => {
    expect([...withAncestors(["a/b/c", "d"])].sort()).toEqual(["a", "a/b", "a/b/c", "d"]);
  });
});
