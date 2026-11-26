import { describe, expect, it } from "vitest";
import {
  applyFrontmatterChanges,
  type FrontmatterChange,
  parseFrontmatterChanges,
  revertFrontmatterChanges,
} from "@/lib/proposals/frontmatter-changes";

const status: FrontmatterChange = { key: "status", from: "draft", to: "done" };
const owner: FrontmatterChange = { key: "owner", to: "agent" };
const stale: FrontmatterChange = { key: "stale", from: true };

describe("an agent's frontmatter changes", () => {
  it("land on the note as it is now, and leave every other key", () => {
    const { frontmatter, applied, kept } = applyFrontmatterChanges(
      { status: "draft", stale: true, next: "ship it" },
      [status, owner, stale],
    );
    expect(frontmatter).toEqual({ status: "done", owner: "agent", next: "ship it" });
    expect(applied).toEqual([status, owner, stale]);
    expect(kept).toEqual([]);
  });

  it("never write over a key the person changed after the agent read it", () => {
    const { frontmatter, applied, kept } = applyFrontmatterChanges(
      { status: "blocked", owner: "me" },
      [status, owner, stale],
    );
    // The person's status and owner stay; the removal of a key that is
    // already gone changes nothing and is no conflict.
    expect(frontmatter).toEqual({ status: "blocked", owner: "me" });
    expect(kept).toEqual([status, owner]);
    expect(applied).toEqual([stale]);
  });

  it("tell a key set to null from a key that is not there", () => {
    const toNull: FrontmatterChange = { key: "due", to: null };
    expect(applyFrontmatterChanges({}, [toNull]).frontmatter).toEqual({ due: null });
    // Added by the agent, but the person set it meanwhile: theirs stays.
    expect(applyFrontmatterChanges({ due: "friday" }, [toNull]).kept).toEqual([toNull]);
  });

  it("count a key the person already set to the agent's value as no conflict", () => {
    const { frontmatter, kept, written } = applyFrontmatterChanges({ status: "done" }, [status]);
    expect(frontmatter).toEqual({ status: "done" });
    expect(kept).toEqual([]);
    // Nothing for an undo to take back: the value was the person's.
    expect(written).toEqual([]);
  });

  it("undo puts back only the keys that still hold the agent's value", () => {
    const after = { status: "done", owner: "edited by me", next: "x" };
    expect(revertFrontmatterChanges(after, [status, owner, stale])).toEqual({
      status: "draft",
      owner: "edited by me",
      next: "x",
      stale: true,
    });
  });

  it("add and put back a key named __proto__ as a key like any other", () => {
    const added = applyFrontmatterChanges({}, [{ key: "__proto__", to: ["a", "b"] }]);
    expect(Object.hasOwn(added.frontmatter, "__proto__")).toBe(true);
    expect(JSON.stringify(added.frontmatter)).toBe('{"__proto__":["a","b"]}');
    expect(added.written).toHaveLength(1);
    const current = JSON.parse('{"__proto__":"x"}');
    const undone = revertFrontmatterChanges(current, [{ key: "__proto__", from: "y", to: "x" }]);
    expect(JSON.stringify(undone)).toBe('{"__proto__":"y"}');
  });

  it("are read only in the shape the bridge seals them", () => {
    expect(parseFrontmatterChanges(undefined)).toEqual([]);
    expect(
      parseFrontmatterChanges([
        { key: "status", from: "draft", to: "done" },
        { key: "tags", to: ["a", "b"] },
        { key: "gone", from: 1 },
      ]),
    ).toEqual([
      { key: "status", from: "draft", to: "done" },
      { key: "tags", to: ["a", "b"] },
      { key: "gone", from: 1 },
    ]);
    for (const bad of [
      "status",
      [{ from: "x", to: "y" }],
      [{ key: "1st", to: "y" }],
      [{ key: "a", to: { nested: true } }],
      [{ key: "a" }],
      [
        { key: "a", to: 1 },
        { key: "a", to: 2 },
      ],
      [{ key: "a", to: 1, extra: true }],
    ]) {
      expect(parseFrontmatterChanges(bad), JSON.stringify(bad)).toBeNull();
    }
  });
});
