import { describe, expect, it } from "vitest";
import {
  ALONGSIDE_START,
  CLASH_AGENT,
  CLASH_END,
  CLASH_START,
  hasUnsettledMarks,
  merge3,
} from "@/lib/diff/merge3";

const lines = (...l: string[]) => l.join("\n");

describe("merge3", () => {
  // Whatever either side wrote is in the result: a change only one side made is
  // taken, and lines both changed are kept twice, marked.
  it.each([
    {
      name: "changes to different lines both land",
      base: lines("one", "two", "three"),
      ours: lines("one", "two, edited by the person", "three"),
      theirs: lines("one", "two", "three, edited by the agent"),
      text: lines("one", "two, edited by the person", "three, edited by the agent"),
      clashes: 0,
    },
    {
      name: "a line the person added survives an agent edit elsewhere",
      base: lines("# Title", "", "body"),
      ours: lines("# Title", "", "body", "", "added later by the person"),
      theirs: lines("# Title", "", "body rewritten"),
      text: lines("# Title", "", "body rewritten", "", "added later by the person"),
      clashes: 0,
    },
    {
      name: "the same line changed on both sides keeps both, marked",
      base: lines("intro", "", "middle", "", "outro"),
      ours: lines("intro", "", "middle by the person", "", "outro"),
      theirs: lines("intro", "", "middle by the agent", "", "outro"),
      text: lines(
        "intro",
        "",
        CLASH_START,
        "",
        "middle by the person",
        "",
        CLASH_AGENT,
        "",
        "middle by the agent",
        "",
        CLASH_END,
        "",
        "outro",
      ),
      clashes: 1,
    },
    {
      name: "both sides making the same change is no clash",
      base: lines("a", "b", "x", "c"),
      ours: lines("a", "B", "x", "c"),
      theirs: lines("a", "B", "x", "C"),
      text: lines("a", "B", "x", "C"),
      clashes: 0,
    },
    {
      name: "with the agent's read missing, the note comes first and the agent's text follows",
      base: null,
      ours: lines("the note now"),
      theirs: lines("the agent's text"),
      text: lines("the note now", "", ALONGSIDE_START, "", "the agent's text", "", CLASH_END),
      clashes: 1,
    },
  ])("$name", ({ base, ours, theirs, text, clashes }) => {
    expect(merge3(base, ours, theirs)).toEqual({ text, clashes });
    // What it marked holds back an accept until the person settles it.
    expect(hasUnsettledMarks(text)).toBe(clashes > 0);
  });

  // A marked part is settled only once every marker line is gone: one left
  // behind would land in the note as text.
  it.each([
    {
      name: "only the opener deleted",
      text: lines("note", "", CLASH_AGENT, "", "agent", "", CLASH_END),
      unsettled: true,
    },
    {
      name: "only the end marker left",
      text: lines("note", "", "agent", "", CLASH_END),
      unsettled: true,
    },
    {
      name: "only the agent's marker left",
      text: lines("note", "", CLASH_AGENT, "", "agent"),
      unsettled: true,
    },
    {
      name: "the end marker as the editor escapes it",
      text: lines("note", "\\*\\*End of both versions.\\*\\*"),
      unsettled: true,
    },
    { name: "every marker deleted", text: lines("note", "", "agent"), unsettled: false },
    {
      name: "a marker's words inside a sentence",
      text: lines("I wrote End of both versions. here"),
      unsettled: false,
    },
  ])("with $name, unsettled: $unsettled", ({ text, unsettled }) => {
    expect(hasUnsettledMarks(text)).toBe(unsettled);
  });
});
