import { describe, expect, it } from "vitest";
import { BRIDGE_VERSION } from "@/lib/bridges/setup";
import { isNewerBridge, newerBridgeThan } from "@/lib/bridges/version";

describe("isNewerBridge", () => {
  it.each([
    ["0.2.0", "0.1.0", true],
    ["0.1.1", "0.1.0", true],
    ["1.0.0", "0.9.9", true],
    ["0.10.0", "0.9.0", true],
    ["0.1.0", "0.1.0", false],
    ["0.1.0", "0.2.0", false],
    ["0.9.9", "1.0.0", false],
    // A suffix is ignored on either side.
    ["0.2.0-rc.1", "0.1.0", true],
    ["0.2.0", "0.2.0-dev", false],
    ["0.2.0+build.5", "0.2.0", false],
    // Anything that does not parse is never newer.
    ["", "0.1.0", false],
    ["junk", "0.1.0", false],
    ["1.2", "0.1.0", false],
    ["1.2.3.4", "0.1.0", false],
    ["1..3", "0.1.0", false],
    ["1.2.3-", "0.1.0", false],
    ["2.0.0", "junk", false],
  ])("%s over %s is %s", (latest, version, newer) => {
    expect(isNewerBridge(latest, version)).toBe(newer);
  });
});

describe("newerBridgeThan", () => {
  it("names this app's bridge when a bridge reports an older one", () => {
    expect(newerBridgeThan("0.0.9", "0.1.0")).toBe("0.1.0");
  });

  it("says nothing for an equal or newer bridge, or one with no version", () => {
    expect(newerBridgeThan("0.1.0", "0.1.0")).toBeNull();
    expect(newerBridgeThan("0.2.0", "0.1.0")).toBeNull();
    expect(newerBridgeThan(null, "0.1.0")).toBeNull();
    expect(newerBridgeThan(undefined, "0.1.0")).toBeNull();
    expect(newerBridgeThan("junk", "0.1.0")).toBeNull();
  });

  it("compares against the bridge this app was built with by default", () => {
    expect(newerBridgeThan("0.0.0")).toBe(BRIDGE_VERSION);
    expect(newerBridgeThan(BRIDGE_VERSION)).toBeNull();
  });
});
