/**
 * The client's copy of the sharing rule.
 *
 * It decides nothing — the engine guards the data — but a wrong answer here
 * mislabels a row, and a row that says "shared" when it is not is the worst
 * possible label on this particular feature. These cases mirror the Rust tests
 * for `resolve_agent_readable` so the two can be compared side by side.
 */

import { describe, expect, it } from "vitest";
import {
  isAgentReadable,
  rulesFrom,
  type SharingRule,
  sharingStateOf,
  writeToStopSharing,
} from "@/lib/folders/sharing";

const rule = (folderPath: string, agentReadable: boolean): SharingRule => ({
  folderPath,
  agentReadable,
});

describe("resolving what agents may read", () => {
  it("shares nothing when no rule exists", () => {
    expect(isAgentReadable("work/notes", [])).toBe(false);
    expect(isAgentReadable("private/x", [rule("work", true)])).toBe(false);
  });

  it("inherits down a shared folder", () => {
    const rules = [rule("work", true)];
    expect(isAgentReadable("work", rules)).toBe(true);
    expect(isAgentReadable("work/notes/deep/x", rules)).toBe(true);
  });

  it("lets a withheld child override a shared parent", () => {
    const rules = [rule("work", true), rule("work/salaries", false)];
    expect(isAgentReadable("work/notes", rules)).toBe(true);
    expect(isAgentReadable("work/salaries/2026", rules)).toBe(false);
  });

  it("lets a shared grandchild override a withheld child", () => {
    const rules = [
      rule("work", true),
      rule("work/salaries", false),
      rule("work/salaries/public", true),
    ];
    expect(isAgentReadable("work/salaries/x", rules)).toBe(false);
    expect(isAgentReadable("work/salaries/public/x", rules)).toBe(true);
  });

  it("does not treat a prefix sibling as being inside the folder", () => {
    const rules = [rule("work", true)];
    expect(isAgentReadable("work-private/x", rules)).toBe(false);
    expect(isAgentReadable("workshop", rules)).toBe(false);
  });

  it("never shares an unfiled note", () => {
    expect(isAgentReadable(null, [rule("work", true)])).toBe(false);
  });

  it("does not depend on rule order", () => {
    const near = [rule("work/salaries", false), rule("work", true)];
    const far = [rule("work", true), rule("work/salaries", false)];
    expect(isAgentReadable("work/salaries/x", near)).toBe(isAgentReadable("work/salaries/x", far));
    expect(isAgentReadable("work/salaries/x", near)).toBe(false);
  });

  it("keeps only settings that hold an opinion", () => {
    expect(
      rulesFrom([
        { folder_path: "a", auto_accept: true, agent_readable: null },
        { folder_path: "b", auto_accept: false, agent_readable: true },
      ]),
    ).toEqual([{ folderPath: "b", agentReadable: true }]);
  });
});

describe("labelling a folder row", () => {
  const rules = [rule("work", true), rule("work/salaries", false)];

  it("distinguishes an own rule from an inherited one", () => {
    expect(sharingStateOf("work", rules)).toBe("shared");
    expect(sharingStateOf("work/notes", rules)).toBe("inherited");
    expect(sharingStateOf("work/salaries", rules)).toBe("withheld");
    expect(sharingStateOf("personal", rules)).toBe("private");
  });
});

/**
 * The write that stops sharing depends on the folder's surroundings, and
 * getting it wrong means the button appears to do nothing.
 */
describe("choosing the write that stops sharing", () => {
  it("withholds a folder that would still be shared by an ancestor", () => {
    const rules = [rule("work", true), rule("work/salaries", true)];
    expect(writeToStopSharing("work/salaries", rules)).toBe(false);
  });

  it("clears the opinion when nothing above it shares the folder", () => {
    expect(writeToStopSharing("work", [rule("work", true)])).toBe(null);
  });

  it("clears rather than withholds when an ancestor is itself withheld", () => {
    const rules = [rule("work", false), rule("work/notes", true)];
    expect(writeToStopSharing("work/notes", rules)).toBe(null);
  });
});
