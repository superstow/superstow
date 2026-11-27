import { describe, expect, it } from "vitest";
import type { Frontmatter } from "@/lib/api/types";
import {
  formatLink,
  frontmatterLinks,
  type LinkSource,
  linkIndex,
  linkTargetFor,
  outgoingLinks,
  parseLink,
  planIdLinkMigration,
  planLinkRewrites,
  resolveLink,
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
    const out = planLinkRewrites(before, after);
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
    ];
    const after = [note("a", "folder/A2"), before[1] as LinkSource, before[2] as LinkSource];
    expect(planLinkRewrites(before, after).get("r")).toEqual({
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
    expect(planLinkRewrites(before, after).get("r")).toEqual({ project: "[[jobs/Plan]]" });
  });

  it("leaves links that still resolve to the same note alone", () => {
    const before = [note("a", "one/A"), note("r", "R", { project: "[[A]]" })];
    const after = [note("a", "two/A"), before[1] as LinkSource];
    expect(planLinkRewrites(before, after).size).toBe(0);
  });

  it("keeps a link pointing at its note when a restore would take its name", () => {
    const before = [
      note("deep", "work/Plan"),
      note("root", "Plan", {}, { deleted_at: "2026-01-01T00:00:00Z" }),
      note("r", "other/R", { project: "[[Plan]]" }),
    ];
    const after = [before[0] as LinkSource, note("root", "Plan"), before[2] as LinkSource];
    expect(planLinkRewrites(before, after).get("r")).toEqual({ project: "[[work/Plan]]" });
  });

  it("updates a link to an unfiled note filed into a folder", () => {
    const before = [
      note("u", null, {}, { unfiled_name: "Loose" }),
      note("r", "R", { project: "[[Loose]]" }),
    ];
    const after = [note("u", "inbox/Loose"), before[1] as LinkSource];
    expect(planLinkRewrites(before, after).size).toBe(0);
    const renamed = [note("u", "inbox/Tight"), before[1] as LinkSource];
    expect(planLinkRewrites(before, renamed).get("r")).toEqual({ project: "[[Tight]]" });
  });

  it("does not touch trashed notes or unresolved links", () => {
    const before = [
      note("a", "A"),
      note("dead", "D", { project: "[[A]]" }, { deleted_at: "2026-01-01T00:00:00Z" }),
      note("r", "R", { project: "[[Nowhere]]" }),
    ];
    const after = [note("a", "B"), before[1] as LinkSource, before[2] as LinkSource];
    expect(planLinkRewrites(before, after).size).toBe(0);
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
    expect(planIdLinkMigration(notes).get("r")).toEqual({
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
    expect(planIdLinkMigration(notes).size).toBe(0);
    const migrated = [note(id2, "Plan"), note("r", "R", { project: "[[Plan]]" })];
    expect(planIdLinkMigration(migrated).size).toBe(0);
  });

  it("does not rewrite a trashed note's frontmatter", () => {
    const notes = [
      note(id1, "Plan"),
      note("dead", "D", { project: id1 }, { deleted_at: "2026-01-01T00:00:00Z" }),
    ];
    expect(planIdLinkMigration(notes).size).toBe(0);
  });
});
