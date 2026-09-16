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
  kind: "folder",
});

/** A rule keyed on one note path rather than on a folder. */
const fileRule = (folderPath: string, agentReadable: boolean): SharingRule => ({
  folderPath,
  agentReadable,
  kind: "file",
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
        { folder_path: "a", auto_accept: true, agent_readable: null, kind: "folder" },
        { folder_path: "b", auto_accept: false, agent_readable: true, kind: "folder" },
      ]),
    ).toEqual([{ folderPath: "b", agentReadable: true, kind: "folder" }]);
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

/**
 * Per-note rules. The client copy of the rule has to agree with the engine's,
 * because a disagreement here shows the user a padlock that is not there.
 */
describe("rules keyed on a single note", () => {
  it("reaches exactly its own path", () => {
    const rules = [fileRule("work/report", true)];
    expect(isAgentReadable("work/report", rules)).toBe(true);
    // A note is not a folder: nothing filed under that path inherits from it.
    expect(isAgentReadable("work/report/appendix", rules)).toBe(false);
    expect(isAgentReadable("work/report-draft", rules)).toBe(false);
    expect(isAgentReadable("work", rules)).toBe(false);
  });

  it("shares one note out of a private folder", () => {
    const rules = [fileRule("private/one", true)];
    expect(isAgentReadable("private/one", rules)).toBe(true);
    expect(isAgentReadable("private/two", rules)).toBe(false);
  });

  it("holds one note back inside a shared folder", () => {
    const rules = [rule("work", true), fileRule("work/salary", false)];
    expect(isAgentReadable("work/anything", rules)).toBe(true);
    expect(isAgentReadable("work/salary", rules)).toBe(false);
  });

  it("beats its folder regardless of the order the rules arrive in", () => {
    const fileFirst = [fileRule("work/x", false), rule("work", true)];
    const folderFirst = [rule("work", true), fileRule("work/x", false)];
    expect(isAgentReadable("work/x", fileFirst)).toBe(false);
    expect(isAgentReadable("work/x", folderFirst)).toBe(false);
  });

  it("labels a note row by its own rule, not by a folder rule at the same key", () => {
    const rules = [rule("work", true), fileRule("work/salary", false)];
    expect(sharingStateOf("work/salary", rules, "file")).toBe("withheld");
    expect(sharingStateOf("work/other", rules, "file")).toBe("inherited");
    expect(sharingStateOf("private/x", rules, "file")).toBe("private");
    expect(sharingStateOf("private/x", [fileRule("private/x", true)], "file")).toBe("shared");
  });

  it("withholds rather than clears when unsharing a note inside a shared folder", () => {
    // The mistake this guards: clearing here leaves the note readable through
    // its folder, so the control would appear to do nothing.
    const rules = [rule("work", true), fileRule("work/salary", true)];
    expect(writeToStopSharing("work/salary", rules, "file")).toBe(false);
  });

  it("clears when the note is the only reason it was readable", () => {
    const rules = [fileRule("private/one", true)];
    expect(writeToStopSharing("private/one", rules, "file")).toBe(null);
  });
});
