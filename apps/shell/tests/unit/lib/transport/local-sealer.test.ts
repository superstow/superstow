/** The sealer behind the explorer's stored prefs, with real crypto and a real key thunk. */

import { describe, expect, it } from "vitest";
import { adForWorkingCopy, encryptEnvelope } from "@/lib/crypto";
import { createLocalSealer } from "@/lib/transport/local-sealer";

const KEY = new Uint8Array(32).fill(1);

describe("createLocalSealer", () => {
  it("round-trips under the current key, and leaves no plain text behind", () => {
    const sealer = createLocalSealer(() => KEY);
    const sealed = sealer.seal("Legal/Divorce");
    expect(sealed).not.toBeNull();
    expect(sealed).not.toContain("Divorce");
    expect(atob(sealed as string)).not.toContain("Divorce");
    expect(sealer.open(sealed as string)).toBe("Legal/Divorce");
  });

  it("does nothing while locked", () => {
    const open = createLocalSealer(() => KEY);
    const sealed = open.seal("x") as string;
    const locked = createLocalSealer(() => null);
    expect(locked.seal("x")).toBeNull();
    expect(locked.open(sealed)).toBeNull();
  });

  it("cannot open a blob sealed under another key", () => {
    const sealed = createLocalSealer(() => KEY).seal("x") as string;
    expect(createLocalSealer(() => new Uint8Array(32).fill(2)).open(sealed)).toBeNull();
  });

  it("cannot open a blob sealed for another role", () => {
    const draft = encryptEnvelope("x", KEY, adForWorkingCopy("explorer"));
    expect(createLocalSealer(() => KEY).open(draft)).toBeNull();
  });

  it("treats junk as unreadable rather than throwing", () => {
    expect(createLocalSealer(() => KEY).open("not an envelope")).toBeNull();
  });
});
