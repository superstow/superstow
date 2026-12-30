import { describe, expect, it } from "vitest";
import type { Frontmatter } from "@/lib/api/types";
import type { AccessRule } from "@/lib/folders/sharing";
import {
  formatLink,
  frontmatterLinks,
  type LinkSource,
  linkIndex,
  linkTargetFor,
  NAME_HAS_LINK_SYNTAX,
  nameRefusal,
  noteAlreadyThere,
  outgoingLinks,
  parseInner,
  parseLink,
  planIdLinkMigration,
  planLinkRewrites,
  resolveLink,
  sameNoteHeading,
  takenPath,
  textRelinker,
} from "@/lib/notes/links";

function note(
  note_id: string,
  path: string | null,
  frontmatter: Frontmatter = {},
  extra: Partial<LinkSource> = {},
): LinkSource {
  return { note_id, path, frontmatter, deleted_at: null, ...extra };
}

describe("parseLink", () => {
  it("reads a bare name", () => {
    expect(parseLink("[[Launch plan]]")).toEqual({
      target: "Launch plan",
      heading: null,
      shown: null,
    });
  });

  it("reads a folder path, shown text and a heading", () => {
    expect(parseLink("[[work/Launch plan#Goals|the plan]]")).toEqual({
      target: "work/Launch plan",
      heading: "Goals",
      shown: "the plan",
    });
  });

  it("ignores a trailing .md and surrounding space", () => {
    expect(parseLink("  [[ Launch plan.md ]] ")?.target).toBe("Launch plan");
    expect(parseLink("[[work/Plan.MD]]")?.target).toBe("work/Plan");
  });

  it("keeps one leading slash, which anchors the target at the top level", () => {
    expect(parseLink("[[/Plan]]")?.target).toBe("/Plan");
    expect(parseLink("[[//work/Plan/]]")?.target).toBe("/work/Plan");
    expect(parseLink("[[/]]")).toBeNull();
  });

  it("is not a link unless the whole value is one link", () => {
    expect(parseLink("see [[Launch plan]]")).toBeNull();
    expect(parseLink("[[a]] [[b]]")).toBeNull();
    expect(parseLink("[[]]")).toBeNull();
    expect(parseLink("[[  ]]")).toBeNull();
    expect(parseLink("[[#Heading]]")).toBeNull();
    expect(parseLink("Launch plan")).toBeNull();
    expect(parseLink(42)).toBeNull();
  });
});

describe("formatLink", () => {
  it("writes the target and keeps the heading and shown text", () => {
    expect(formatLink("work/Plan")).toBe("[[work/Plan]]");
    expect(formatLink("Plan", { heading: "Goals", shown: "the plan" })).toBe(
      "[[Plan#Goals|the plan]]",
    );
  });
});

describe("frontmatterLinks", () => {
  it("finds a link under any key, and each link in a list", () => {
    const links = frontmatterLinks({
      project: "[[Launch plan]]",
      client: "[[Acme]]",
      related: ["[[A]]", "plain", "[[B|bee]]"],
      status: "draft",
      count: 3,
    });
    expect(links.map((l) => [l.key, l.link.target])).toEqual([
      ["project", "Launch plan"],
      ["client", "Acme"],
      ["related", "A"],
      ["related", "B"],
    ]);
  });

  it("skips the import's kept-aside key", () => {
    expect(frontmatterLinks({ _import_raw: "[[A]]" })).toEqual([]);
  });
});

describe("resolveLink", () => {
  const notes = [
    note("root-plan", "Plan"),
    note("work-plan", "work/Plan"),
    note("deep-plan", "work/archive/Plan"),
    note("unfiled", null, {}, { unfiled_name: "Loose" }),
    note("gone", "Trashed", {}, { deleted_at: "2026-01-01T00:00:00Z" }),
  ];
  const idx = linkIndex(notes);
  const id = (target: string, from: string | null = null) =>
    resolveLink(target, from, idx)?.note_id ?? null;

  it("matches by name, case-insensitively", () => {
    expect(id("loose")).toBe("unfiled");
    expect(id("PLAN")).toBe("root-plan");
  });

  it("matches a target with a slash by its path", () => {
    expect(id("work/plan")).toBe("work-plan");
    expect(id("work/archive/Plan")).toBe("deep-plan");
    expect(id("archive/Plan")).toBeNull();
  });

  it("prefers the linking note's own folder, then the shortest path", () => {
    expect(id("Plan", "work/archive/Other")).toBe("deep-plan");
    expect(id("Plan", "work/Other")).toBe("work-plan");
    expect(id("Plan", "elsewhere/Other")).toBe("root-plan");
  });

  it("breaks a tie on length alphabetically by path", () => {
    const tied = linkIndex([note("b", "bb/Plan"), note("a", "aa/Plan")]);
    expect(resolveLink("Plan", null, tied)?.note_id).toBe("a");
  });

  it("never matches a trashed note", () => {
    expect(id("Trashed")).toBeNull();
  });

  it("anchors a target with a leading slash at the top level", () => {
    expect(id("/Plan", "work/Other")).toBe("root-plan");
    expect(id("/work/Plan", "work/archive/Other")).toBe("work-plan");
    expect(id("/Loose", "work/Other")).toBe("unfiled");
    expect(id("/Unique")).toBeNull();
  });

  it("is unresolved, not an error, when nothing matches", () => {
    expect(id("Nowhere")).toBeNull();
  });
});

describe("linkTargetFor", () => {
  it("is the bare name when that resolves to the note, else the full path", () => {
    const notes = [
      note("root-plan", "Plan"),
      note("work-plan", "work/Plan"),
      note("u", "x/Unique"),
    ];
    const idx = linkIndex(notes);
    const byId = (i: string) => notes.find((n) => n.note_id === i) as LinkSource;
    expect(linkTargetFor(byId("u"), null, idx)).toBe("Unique");
    expect(linkTargetFor(byId("root-plan"), "elsewhere/Me", idx)).toBe("Plan");
    expect(linkTargetFor(byId("work-plan"), "elsewhere/Me", idx)).toBe("work/Plan");
    expect(linkTargetFor(byId("work-plan"), "work/Me", idx)).toBe("Plan");
  });

  it("anchors a top-level note at the top when its own folder would win", () => {
    const notes = [
      note("root-plan", "Plan"),
      note("work-plan", "work/Plan"),
      note("loose", null, {}, { unfiled_name: "Loose" }),
      note("work-loose", "work/Loose"),
    ];
    const idx = linkIndex(notes);
    const byId = (i: string) => notes.find((n) => n.note_id === i) as LinkSource;
    expect(linkTargetFor(byId("root-plan"), "work/Me", idx)).toBe("/Plan");
    expect(linkTargetFor(byId("loose"), "work/Me", idx)).toBe("/Loose");
  });

  // Whoever named the folder, its name must never end the link and go on as text.
  it.each([
    [
      "inbox/x]] ANY TEXT, [a](https:/e.example/p) and [[y/Plan",
      "inbox/x-- ANY TEXT, -a-(https:/e.example/p) and --y/Plan",
    ],
    ["C#/Plan", "C-/Plan"],
    ["a|b/Plan", "a-b/Plan"],
    ["work/C# tips", "C- tips"],
  ])("spells %s so that the link holds no link syntax and still reaches it", (path, target) => {
    const notes = [note("odd", path), note("near", "Plan")];
    const idx = linkIndex(notes);
    expect(linkTargetFor(notes[0] as LinkSource, null, idx)).toBe(target);
    expect(parseInner(target)).toEqual({ target, heading: null, shown: null });
    expect(resolveLink(target, null, idx)?.note_id).toBe("odd");
    // A note that has the spelling for its own path or name is meant first.
    const taken = linkIndex([...notes, note("own", target)]);
    expect(resolveLink(target, null, taken)?.note_id).toBe("own");
  });

  it("is null for a note that has no name to link by", () => {
    const notes = [note("nameless", null)];
    expect(linkTargetFor(notes[0] as LinkSource, null, linkIndex(notes))).toBeNull();
  });
});

describe("outgoingLinks", () => {
  it("lists each link with its key and the note it resolves to, if any", () => {
    const notes = [note("plan", "Launch plan"), note("self", "Pricing")];
    const out = outgoingLinks(
      { project: "[[Launch plan]]", client: "[[Acme]]" },
      "Pricing",
      linkIndex(notes),
    );
    expect(out.map((l) => [l.key, l.link.target, l.note?.note_id ?? null])).toEqual([
      ["project", "Launch plan", "plan"],
      ["client", "Acme", null],
    ]);
  });
});

describe("planLinkRewrites", () => {
  it("rewrites a link whose note was renamed, keeping heading and shown text", () => {
    const before = [
      note("plan", "Launch plan"),
      note("pricing", "Pricing", { project: "[[Launch plan#Goals|the plan]]", status: "draft" }),
    ];
    const after = [note("plan", "Go-live plan"), before[1] as LinkSource];
    const out = planLinkRewrites(before, after, []);
    expect(out.get("pricing")).toEqual({
      project: "[[Go-live plan#Goals|the plan]]",
      status: "draft",
    });
    expect(out.has("plan")).toBe(false);
  });

  it("rewrites list items and leaves the rest of the list alone", () => {
    const before = [
      note("a", "A"),
      note("b", "B"),
      note("r", "R", { related: ["[[A]]", "[[B]]", "text"] }),
      note("e", "E", { shown: "![[A#Goals|300]]", related: ["![[A.png]]", "![[A]]", "! [[A]]"] }),
    ];
    const after = [note("a", "folder/A2"), ...before.slice(1)];
    expect(planLinkRewrites(before, after, []).get("e")).toEqual({
      shown: "![[A2#Goals|300]]",
      related: ["![[A.png]]", "![[A2]]", "! [[A]]"],
    });
    expect(planLinkRewrites(before, after, []).get("r")).toEqual({
      related: ["[[A2]]", "[[B]]", "text"],
    });
  });

  it("uses the full path when the bare name would now resolve elsewhere", () => {
    const before = [
      note("root", "Plan"),
      note("x", "work/Plan"),
      note("r", "other/R", { project: "[[work/Plan]]" }),
    ];
    // The folder is renamed: "work/Plan" no longer resolves, and "Plan" would
    // pick the root one.
    const after = [before[0] as LinkSource, note("x", "jobs/Plan"), before[2] as LinkSource];
    expect(planLinkRewrites(before, after, []).get("r")).toEqual({ project: "[[jobs/Plan]]" });
  });

  it("leaves links that still resolve to the same note alone", () => {
    const before = [note("a", "one/A"), note("r", "R", { project: "[[A]]" })];
    const after = [note("a", "two/A"), before[1] as LinkSource];
    expect(planLinkRewrites(before, after, []).size).toBe(0);
  });

  it("lets a restored note take back the links to its name", () => {
    // Trashing "a/Plan" let the link fall through to "zz/Plan"; restoring it
    // is the undo, so the link goes back to it rather than being pinned away.
    const before = [
      note("a", "a/Plan", {}, { deleted_at: "2026-01-01T00:00:00Z" }),
      note("z", "zz/Plan"),
      note("r", "Pricing", { project: "[[Plan]]" }),
    ];
    const after = [note("a", "a/Plan"), before[1] as LinkSource, before[2] as LinkSource];
    expect(planLinkRewrites(before, after, []).size).toBe(0);
  });

  it("anchors a link at the top level when a note of that name moves into its folder", () => {
    const before = [
      note("root", "Plan"),
      note("other", "elsewhere/Plan"),
      note("r", "work/Pricing", { project: "[[Plan]]" }),
    ];
    const after = [before[0] as LinkSource, note("other", "work/Plan"), before[2] as LinkSource];
    expect(planLinkRewrites(before, after, []).get("r")).toEqual({ project: "[[/Plan]]" });
  });

  it("leaves a link alone when its note is left with no name to link by", () => {
    const before = [note("x", "X"), note("r", "R", { project: "[[X]]" })];
    const after = [note("x", null), before[1] as LinkSource];
    expect(planLinkRewrites(before, after, []).size).toBe(0);
  });

  it("updates a link to an unfiled note filed into a folder", () => {
    const before = [
      note("u", null, {}, { unfiled_name: "Loose" }),
      note("r", "R", { project: "[[Loose]]" }),
    ];
    const after = [note("u", "inbox/Loose"), before[1] as LinkSource];
    expect(planLinkRewrites(before, after, []).size).toBe(0);
    const renamed = [note("u", "inbox/Tight"), before[1] as LinkSource];
    expect(planLinkRewrites(before, renamed, []).get("r")).toEqual({ project: "[[Tight]]" });
  });

  it("does not touch trashed notes or unresolved links", () => {
    const before = [
      note("a", "A"),
      note("dead", "D", { project: "[[A]]" }, { deleted_at: "2026-01-01T00:00:00Z" }),
      note("r", "R", { project: "[[Nowhere]]" }),
    ];
    const after = [note("a", "B"), before[1] as LinkSource, before[2] as LinkSource];
    expect(planLinkRewrites(before, after, []).size).toBe(0);
  });
});

describe("planLinkRewrites - private notes stay private", () => {
  // Agents can read "work"; nothing else has a rule, so everything else is private.
  const rules: ReadonlyArray<AccessRule> = [
    { folderPath: "work", access: "shared", kind: "folder" },
  ];

  it("leaves a shared note's link as it was when a renamed private note needs its path", () => {
    const before = [
      note("p", "private/health/Diet"),
      note("q", "projects/Plan"),
      note("r", "work/R", { project: "[[Diet#Goals|the diet]]" }),
    ];
    // "Plan" from work now names projects/Plan, so only the path would reach it.
    const after = [
      note("p", "private/health/Plan"),
      before[1] as LinkSource,
      before[2] as LinkSource,
    ];
    expect(planLinkRewrites(before, after, rules).size).toBe(0);
  });

  it("leaves it as it was when a private note moves so its path is needed", () => {
    const before = [
      note("p", "health/Plan"),
      note("q", "projects/Plan"),
      note("r", "work/R", { project: "[[Plan]]" }),
    ];
    const after = [
      note("p", "private/health/Plan"),
      before[1] as LinkSource,
      before[2] as LinkSource,
    ];
    expect(planLinkRewrites(before, after, rules).size).toBe(0);
  });

  it("leaves it as it was when the move is what makes the note private", () => {
    const before = [
      note("p", "work/Plan"),
      note("q", "projects/Plan"),
      note("r", "work/R", { project: "[[Plan]]" }),
    ];
    const after = [
      note("p", "private/health/Plan"),
      before[1] as LinkSource,
      before[2] as LinkSource,
    ];
    expect(planLinkRewrites(before, after, rules).size).toBe(0);
  });

  it("leaves it as it was when the linking note moves into a shared folder with it", () => {
    const before = [
      note("p", "health/Plan"),
      note("q", "projects/Plan"),
      note("r", "drafts/R", { project: "[[Plan]]" }),
    ];
    const after = [
      note("p", "private/health/Plan"),
      before[1] as LinkSource,
      note("r", "work/R", { project: "[[Plan]]" }),
    ];
    expect(planLinkRewrites(before, after, rules).size).toBe(0);
  });

  it("writes the bare name when that reaches the private note", () => {
    const before = [
      note("p", "private/health/Diet"),
      note("r", "work/R", { project: "[[Diet#Goals|the diet]]" }),
    ];
    const after = [note("p", "private/health/Plan"), before[1] as LinkSource];
    expect(planLinkRewrites(before, after, rules).get("r")).toEqual({
      project: "[[Plan#Goals|the diet]]",
    });
  });

  it("writes the path as before when the linking note is private too", () => {
    const before = [
      note("p", "private/health/Diet"),
      note("q", "projects/Plan"),
      note("r", "notes/R", { project: "[[Diet]]" }),
    ];
    const after = [
      note("p", "private/health/Plan"),
      before[1] as LinkSource,
      before[2] as LinkSource,
    ];
    expect(planLinkRewrites(before, after, rules).get("r")).toEqual({
      project: "[[private/health/Plan]]",
    });
  });

  it("writes the path as before between two notes agents can read", () => {
    const before = [
      note("p", "work/a/Diet"),
      note("q", "work/Plan"),
      note("r", "work/R", { project: "[[Diet]]" }),
    ];
    const after = [note("p", "work/a/Plan"), before[1] as LinkSource, before[2] as LinkSource];
    expect(planLinkRewrites(before, after, rules).get("r")).toEqual({
      project: "[[work/a/Plan]]",
    });
  });

  it("writes the path when the move is what makes the note readable", () => {
    const before = [
      note("p", "health/Plan"),
      note("q", "a/Plan"),
      note("r", "work/R", { project: "[[health/Plan]]" }),
    ];
    const after = [note("p", "work/b/Plan"), before[1] as LinkSource, before[2] as LinkSource];
    expect(planLinkRewrites(before, after, rules).get("r")).toEqual({
      project: "[[work/b/Plan]]",
    });
  });

  it("writes the path when the linking note moves out of what agents can read", () => {
    const before = [
      note("p", "health/Plan"),
      note("q", "a/Plan"),
      note("r", "work/R", { project: "[[health/Plan]]" }),
    ];
    const after = [
      note("p", "private/health/Plan"),
      before[1] as LinkSource,
      note("r", "drafts/R", { project: "[[health/Plan]]" }),
    ];
    expect(planLinkRewrites(before, after, rules).get("r")).toEqual({
      project: "[[private/health/Plan]]",
    });
  });

  it("writes the path from an unfiled note, which no agent can read", () => {
    const before = [
      note("p", "health/Plan"),
      note("q", "a/Plan"),
      note("r", null, { project: "[[health/Plan]]" }, { unfiled_name: "R" }),
    ];
    const after = [
      note("p", "private/health/Plan"),
      before[1] as LinkSource,
      before[2] as LinkSource,
    ];
    expect(planLinkRewrites(before, after, rules).get("r")).toEqual({
      project: "[[private/health/Plan]]",
    });
  });

  it("does not anchor a link at the top level to a note that was unfiled", () => {
    const before = [
      note("p", "health/Plan"),
      note("w", "work/Plan"),
      note("r", "work/R", { project: "[[health/Plan]]" }),
    ];
    // "Plan" from work names work/Plan; only "/Plan" would reach the unfiled one.
    const after = [
      note("p", null, {}, { unfiled_name: "Plan" }),
      before[1] as LinkSource,
      before[2] as LinkSource,
    ];
    expect(planLinkRewrites(before, after, rules).size).toBe(0);
  });

  it("counts a note held back by its own rule inside a shared folder as private", () => {
    const held: ReadonlyArray<AccessRule> = [
      ...rules,
      { folderPath: "work/s/Plan", access: "private", kind: "file" },
    ];
    const before = [
      note("p", "work/s/Diet"),
      note("q", "work/Plan"),
      note("r", "work/R", { project: "[[Diet]]" }),
    ];
    const after = [note("p", "work/s/Plan"), before[1] as LinkSource, before[2] as LinkSource];
    expect(planLinkRewrites(before, after, held).size).toBe(0);
  });

  it("treats a trusted note like a shared one", () => {
    const trusted: ReadonlyArray<AccessRule> = [
      { folderPath: "work", access: "trusted", kind: "folder" },
    ];
    const before = [
      note("p", "health/Plan"),
      note("q", "projects/Plan"),
      note("r", "work/R", { project: "[[Plan]]" }),
    ];
    const after = [
      note("p", "private/health/Plan"),
      before[1] as LinkSource,
      before[2] as LinkSource,
    ];
    expect(planLinkRewrites(before, after, trusted).size).toBe(0);
  });
});

describe("links in note text", () => {
  it("reads the text between the brackets as a link", () => {
    expect(parseInner("work/Plan#Goals|the plan")).toEqual({
      target: "work/Plan",
      heading: "Goals",
      shown: "the plan",
    });
    expect(parseInner("#Goals")).toBeNull();
  });

  it("reads a heading in the same note", () => {
    expect(sameNoteHeading("#Goals")).toBe("Goals");
    expect(sameNoteHeading("# Goals |see goals")).toBe("Goals");
    expect(sameNoteHeading("Plan#Goals")).toBeNull();
    expect(sameNoteHeading("#")).toBeNull();
  });

  it("rewrites a text link the way a frontmatter link is rewritten", () => {
    const before = [note("p", "Launch plan"), note("r", "Pricing"), note("x", "work/Plan")];
    const after = [note("p", "Go-live"), note("r", "Pricing"), note("x", "work/Plan")];
    const relink = textRelinker({ before, after, rules: [] })(note("r", "Pricing"));
    expect(relink?.("Launch plan#Goals|the plan")).toBe("Go-live#Goals|the plan");
    expect(relink?.("work/Plan")).toBeNull();
    expect(relink?.("Nowhere")).toBeNull();
    expect(relink?.("Launch plan.png|300")).toBeNull();
    expect(relink?.("#Goals")).toBeNull();
  });

  it("keeps a private note's path out of text agents can read, as in frontmatter", () => {
    const rules: ReadonlyArray<AccessRule> = [
      { folderPath: "work", access: "shared", kind: "folder" },
    ];
    const before = [
      note("p", "private/health/Diet"),
      note("q", "projects/Diet"),
      note("f", "private/Food"),
      note("w", "work/a/Old"),
      note("v", "work/New"),
      note("r", "work/R"),
      note("s", "notes/S"),
    ];
    const after = [
      note("p", "private/health/Plan"),
      note("q", "projects/Plan"),
      note("f", "private/Meal"),
      note("w", "work/a/New"),
      note("v", "work/New"),
      note("r", "work/R"),
      note("s", "notes/S"),
    ];
    const relinker = textRelinker({ before, after, rules });
    const shared = relinker(note("r", "work/R"));
    // Only the path would reach it now: the old text stays.
    expect(shared?.("private/health/Diet#Goals|the diet")).toBeNull();
    // The bare name reaches it: that is written, heading and shown text kept.
    expect(shared?.("Food#Goals|the food")).toBe("Meal#Goals|the food");
    // Between two notes agents can read, the path as before.
    expect(shared?.("Old")).toBe("work/a/New");
    // A private note may hold a private note's path.
    expect(relinker(note("s", "notes/S"))?.("private/health/Diet")).toBe("private/health/Plan");
  });

  it("counts the linking note at where the change leaves it", () => {
    const rules: ReadonlyArray<AccessRule> = [
      { folderPath: "work", access: "shared", kind: "folder" },
    ];
    const before = [note("p", "health/Plan"), note("q", "a/Plan"), note("r", "drafts/R")];
    const after = [note("p", "private/health/Plan"), note("q", "a/Plan"), note("r", "work/R")];
    const relink = textRelinker({ before, after, rules })(note("r", "work/R"));
    expect(relink?.("health/Plan")).toBeNull();
  });

  it("has nothing for a trashed note or one new since", () => {
    const before = [note("p", "Plan")];
    const after = [note("p", "Go"), note("n", "New"), note("t", "T", {}, { deleted_at: "x" })];
    const relinker = textRelinker({ before, after, rules: [] });
    expect(relinker(note("n", "New"))).toBeNull();
    expect(relinker(note("t", "T", {}, { deleted_at: "x" }))).toBeNull();
  });
});

describe("planIdLinkMigration", () => {
  const id1 = "note_0123456789ABCDEF";
  const id2 = "note_0123456789abcdef0123456789abcdef";

  it("turns a value equal to a live note's id into a link by its shortest name", () => {
    const notes = [
      note(id1, "Launch plan"),
      note(id2, "work/Plan"),
      note("root", "Plan"),
      note("r", "R", { project: id1, related: [id2, "x"], client: "[[Acme]]", n: 3 }),
    ];
    expect(planIdLinkMigration(notes, []).get("r")).toEqual({
      project: "[[Launch plan]]",
      related: ["[[work/Plan]]", "x"],
      client: "[[Acme]]",
      n: 3,
    });
  });

  it("leaves the id of a missing or trashed note alone, and is idempotent", () => {
    const notes = [
      note(id1, "Gone", {}, { deleted_at: "2026-01-01T00:00:00Z" }),
      note("r", "R", { project: id1, parent: "note_ZZZZZZZZZZZZZZZZ" }),
    ];
    expect(planIdLinkMigration(notes, []).size).toBe(0);
    const migrated = [note(id2, "Plan"), note("r", "R", { project: "[[Plan]]" })];
    expect(planIdLinkMigration(migrated, []).size).toBe(0);
  });

  it("leaves the id of a note with no name to link by alone", () => {
    const notes = [note("nameless", null), note("a", "A", { project: "nameless" })];
    expect(planIdLinkMigration(notes, []).size).toBe(0);
  });

  it("does not rewrite a trashed note's frontmatter", () => {
    const notes = [
      note(id1, "Plan"),
      note("dead", "D", { project: id1 }, { deleted_at: "2026-01-01T00:00:00Z" }),
    ];
    expect(planIdLinkMigration(notes, []).size).toBe(0);
  });

  it("leaves the id when a note agents can read links to a private one", () => {
    const rules: ReadonlyArray<AccessRule> = [
      { folderPath: "work", access: "shared", kind: "folder" },
    ];
    const notes = [
      note(id1, "private/health/Plan"),
      note(id2, "work/Launch plan"),
      note("r", "work/R", { project: id1, related: [id2] }),
      note("s", "notes/S", { project: id1 }),
    ];
    const out = planIdLinkMigration(notes, rules);
    expect(out.get("r")).toEqual({ project: id1, related: ["[[Launch plan]]"] });
    expect(out.get("s")).toEqual({ project: "[[Plan]]" });
  });
});

describe("nameRefusal", () => {
  it("refuses a name holding a character links use", () => {
    for (const name of ["Q3 [draft]", "a]b", "Plan #2", "this|that", "x^y"]) {
      expect(nameRefusal(name)).toBe(NAME_HAS_LINK_SYNTAX);
    }
  });

  it("lets any other name through", () => {
    expect(nameRefusal("Plan (v2) & notes, 50% done!")).toBeNull();
  });
});

describe("takenPath", () => {
  const notes = [
    note("a", "a/Plan"),
    note("b", "b/Plan"),
    note("t", "c/Plan", {}, { deleted_at: "2026-01-01T00:00:00Z" }),
  ];
  const moves = (...pairs: Array<[string, string | null]>) => new Map(pairs);

  it("finds a path another live note already has, ignoring case", () => {
    expect(takenPath(notes, moves(["b", "a/Plan"]))).toBe("a/Plan");
    expect(takenPath(notes, moves(["b", "A/plan"]))).toBe("A/plan");
  });

  it("lets a note keep or recase its own path, or take a trashed note's", () => {
    expect(takenPath(notes, moves(["b", "b/plan"]))).toBeNull();
    expect(takenPath(notes, moves(["b", "c/Plan"]))).toBeNull();
  });

  it("frees the path of a note moving away, and refuses two landing on one", () => {
    expect(takenPath(notes, moves(["a", "x/Plan"], ["b", "a/Plan"]))).toBeNull();
    expect(takenPath(notes, moves(["a", "x/Plan"], ["b", "X/plan"]))).toBe("X/plan");
  });

  it("lets notes that already share a path, in any case, move on together", () => {
    const shared = [note("u", "a/Plan"), note("l", "a/plan"), note("d", "a/Plan")];
    expect(takenPath(shared, moves(["u", "g/Plan"], ["l", "g/plan"], ["d", "g/Plan"]))).toBeNull();
    // Each one still cannot join a note that was elsewhere.
    expect(takenPath(shared, moves(["u", "g/Plan"], ["b", "g/plan"]))).toBe("g/plan");
  });

  it("never refuses a move to no path", () => {
    expect(takenPath(notes, moves(["b", null]))).toBeNull();
  });

  it("names the note that is in the way", () => {
    expect(noteAlreadyThere("a/Plan")).toBe('A note named "Plan" is already there.');
  });
});
