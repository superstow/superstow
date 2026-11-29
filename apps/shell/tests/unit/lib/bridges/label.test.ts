import { describe, expect, it } from "vitest";
import { BRIDGE_LABEL_MAX, bridgeLabelProblem, cleanBridgeLabel } from "@/lib/bridges/label";

describe("cleanBridgeLabel", () => {
  it.each([
    ["laptop", "laptop"],
    ["  work laptop  ", "work laptop"],
    ["x".repeat(BRIDGE_LABEL_MAX), "x".repeat(BRIDGE_LABEL_MAX)],
    // Counted in characters, as the server counts them, not UTF-16 units.
    ["\u{1F4BB}".repeat(BRIDGE_LABEL_MAX), "\u{1F4BB}".repeat(BRIDGE_LABEL_MAX)],
  ])("keeps %j as %j", (typed, want) => {
    expect(cleanBridgeLabel(typed)).toBe(want);
    expect(bridgeLabelProblem(typed)).toBeNull();
  });

  it.each([
    ["", /a name/],
    ["   ", /a name/],
    ["x".repeat(BRIDGE_LABEL_MAX + 1), /64 characters/],
    ["two\nlines", /one line/],
    ["tab\there", /one line/],
  ])("refuses %j and says why", (typed, why) => {
    expect(cleanBridgeLabel(typed)).toBeNull();
    expect(bridgeLabelProblem(typed)).toMatch(why);
  });
});
