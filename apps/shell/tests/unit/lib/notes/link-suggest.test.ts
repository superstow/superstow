/**
 * Suggesting notes while a link is typed: where an open `[[` is, which notes
 * (and aliases) match it and in what order, what choosing one inserts, and
 * how a link goes into the frontmatter's YAML.
 */

import { describe, expect, it } from "vitest";
import type { Frontmatter, NoteMetadata } from "@/lib/api/types";
import {
  aliasesOf,
  openLinkAt,
  suggestHeadings,
  suggestNotes,
  yamlLinkEdit,
} from "@/lib/notes/link-suggest";

function note(
  id: string,
  path: string | null,
  frontmatter: Frontmatter = {},
  extra: Partial<NoteMetadata> = {},
): NoteMetadata {
  return {
    note_id: id,
    path,
    frontmatter,
    structure: null,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    deleted_at: null,
    ...extra,
  };
}

describe("openLinkAt", () => {
  it("finds a link being typed, with what is typed so far", () => {
    expect(openLinkAt("See [[Lau")).toEqual({ kind: "note", start: 4, query: "Lau" });
    expect(openLinkAt("[[")).toEqual({ kind: "note", start: 0, query: "" });
  });

  it("is the heading stage after a name and `#`", () => {
    expect(openLinkAt("x [[Launch plan#Ri")).toEqual({
      kind: "heading",
      start: 2,
      target: "Launch plan",
      query: "Ri",
    });
  });

  it("closes once shown text starts, or the link is closed", () => {
    expect(openLinkAt("[[Plan|sh")).toBeNull();
    expect(openLinkAt("[[Plan]] and")).toBeNull();
    expect(openLinkAt("no link")).toBeNull();
  });

  it("is not an embed, an escaped bracket, or a heading in this note", () => {
    expect(openLinkAt("![[Pic")).toBeNull();
    expect(openLinkAt("\\[[Pic")).toBeNull();
    expect(openLinkAt("[[#Intro")).toBeNull();
  });

  it("does not reach across a bracket or a line", () => {
    expect(openLinkAt("[[a [b")).toBeNull();
    expect(openLinkAt("[[a\nb")).toBeNull();
    // An atom (another link) in between.
    expect(openLinkAt("[[a￼b")).toBeNull();
  });
});

describe("aliasesOf", () => {
  it("reads a list, or a plain string as one alias", () => {
    expect(aliasesOf({ aliases: ["LP", " Roadmap "] })).toEqual(["LP", "Roadmap"]);
    expect(aliasesOf({ aliases: "LP" })).toEqual(["LP"]);
    expect(aliasesOf({})).toEqual([]);
  });

  it("drops blanks, repeats and what a link cannot hold", () => {
    expect(aliasesOf({ aliases: ["LP", "lp", "", "a|b", "c]]", "d[e"] })).toEqual(["LP"]);
  });
});

describe("suggestNotes", () => {
  const notes = [
    note("plan", "Launch plan", {}, { updated_at: "2026-02-01T00:00:00Z" }),
    note("work-plan", "work/Launch plan"),
    note("price", "work/Pricing", { aliases: ["Cost model"] }),
    note("search", "Search"),
    note("gone", "Lost plan", {}, { deleted_at: "2026-03-01T00:00:00Z" }),
    note("unfiled", null, {}, { unfiled_name: "Loose idea" }),
  ];

  it("ranks fuzzy matches on the name, best first", () => {
    const got = suggestNotes("lp", notes, null).map((s) => s.note.note_id);
    // Both Launch plans match on word starts; trashed notes never do.
    expect(got.slice(0, 2).sort()).toEqual(["plan", "work-plan"]);
    expect(got).not.toContain("gone");
    expect(got).not.toContain("search");
  });

  it("inserts the shortest form that resolves, and shows the folder of shared names", () => {
    const got = suggestNotes("launch", notes, null);
    const top = got.find((s) => s.note.note_id === "plan");
    const nested = got.find((s) => s.note.note_id === "work-plan");
    expect(top?.inner).toBe("Launch plan");
    expect(nested?.inner).toBe("work/Launch plan");
    expect(top?.folder).toBe("");
    expect(nested?.folder).toBe("work");
    const unique = suggestNotes("pricing", notes, null)[0];
    expect(unique?.inner).toBe("Pricing");
    expect(unique?.folder).toBeNull();
  });

  it("matches an alias and inserts the name with the alias as shown text", () => {
    const got = suggestNotes("cost", notes, null);
    expect(got[0]?.note.note_id).toBe("price");
    expect(got[0]?.alias).toBe("Cost model");
    expect(got[0]?.inner).toBe("Pricing|Cost model");
  });

  it("lists a note once, under its better match", () => {
    // "c" is in Pricing and starts Cost model: the alias wins.
    const got = suggestNotes("c", notes, null).filter((s) => s.note.note_id === "price");
    expect(got).toHaveLength(1);
    expect(got[0]?.alias).toBe("Cost model");
  });

  it("matches a path when the query has a slash", () => {
    const got = suggestNotes("work/lau", notes, null);
    expect(got[0]?.note.note_id).toBe("work-plan");
  });

  it("offers an unfiled note by the name it kept", () => {
    expect(suggestNotes("loose", notes, null)[0]?.inner).toBe("Loose idea");
  });

  it("puts the most recently changed first with nothing typed", () => {
    expect(suggestNotes("", notes, null)[0]?.note.note_id).toBe("plan");
  });

  it("caps the list", () => {
    const many = Array.from({ length: 40 }, (_, i) => note(`n${i}`, `Note ${i}`));
    expect(suggestNotes("note", many, null, 10)).toHaveLength(10);
  });
});

describe("suggestHeadings", () => {
  it("ranks a note's headings and keeps the target as typed", () => {
    const got = suggestHeadings("ri", "Launch plan", ["Intro", "Risks", "Pricing", "Risks"]);
    expect(got.map((h) => h.heading)).toEqual(["Risks", "Pricing"]);
    expect(got[0]?.inner).toBe("Launch plan#Risks");
  });

  it("leaves out a heading a link cannot hold", () => {
    expect(suggestHeadings("", "P", ["A | B", "C"]).map((h) => h.heading)).toEqual(["C"]);
  });
});

describe("yamlLinkEdit", () => {
  it("quotes a link that starts a value", () => {
    const value = "related: [[Lau";
    expect(yamlLinkEdit(value, 9, value.length, "Launch plan")).toEqual({
      from: 9,
      to: value.length,
      text: '"[[Launch plan]]"',
    });
  });

  it("quotes a list item, and a flow list item", () => {
    const item = "related:\n  - [[Lau";
    expect(yamlLinkEdit(item, 13, item.length, "Plan").text).toBe('"[[Plan]]"');
    const flow = "related: [a, [[Lau";
    expect(yamlLinkEdit(flow, 13, flow.length, "Plan").text).toBe('"[[Plan]]"');
    // A bracket inside a quoted item does not close the list.
    const quoted = 'related: ["a]", [[Lau';
    expect(yamlLinkEdit(quoted, 16, quoted.length, "Plan").text).toBe('"[[Plan]]"');
  });

  it("closes a quote already opened", () => {
    const value = 'related: "[[Lau';
    expect(yamlLinkEdit(value, 10, value.length, "Plan").text).toBe('[[Plan]]"');
    const closed = 'related: "[[Lau"';
    expect(yamlLinkEdit(closed, 10, closed.length - 1, "Plan").text).toBe("[[Plan]]");
    const single = "related: '[[Lau";
    expect(yamlLinkEdit(single, 10, single.length, "It's").text).toBe("[[It''s]]'");
  });

  it("escapes what a double-quoted value needs", () => {
    const value = "related: [[";
    expect(yamlLinkEdit(value, 9, value.length, 'Say "hi"').text).toBe('"[[Say \\"hi\\"]]"');
  });

  it("leaves a link inside other text unquoted", () => {
    const value = "summary: see [[Lau";
    expect(yamlLinkEdit(value, 13, value.length, "Plan").text).toBe("[[Plan]]");
  });

  it("leaves a link after a comma in plain text unquoted", () => {
    const value = "title: foo, [[Lau";
    expect(yamlLinkEdit(value, 12, value.length, "Plan").text).toBe("[[Plan]]");
    // A flow list closed earlier on the line is not open either.
    const closed = "tags: [a], [[Lau";
    expect(yamlLinkEdit(closed, 11, closed.length, "Plan").text).toBe("[[Plan]]");
  });

  it("takes in closing brackets already typed after the caret", () => {
    const value = "related: [[Lau]]";
    expect(yamlLinkEdit(value, 9, 14, "Plan")).toEqual({
      from: 9,
      to: 16,
      text: '"[[Plan]]"',
    });
  });
});
