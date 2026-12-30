/**
 * The web transport with sealed metadata: what the server can and cannot see,
 * and the folder, rule and search features that moved into the browser
 * because the server can no longer read what they need.
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { ApiErrorResponse } from "@/lib/api/errors";
import type { Access } from "@/lib/api/types";
import { registerOpenEditor } from "@/lib/notes/open-editors";
import type { Transport } from "@/lib/transport/types";
import { type FakeServer, installFakeServer, reboundDoc } from "./fake-server";
import {
  approveBridge,
  intercept,
  json,
  TEST_KDF as KDF,
  TEST_SECRET as SECRET,
  unlockedHttpTransport as unlocked,
} from "./harness";

/** Request bodies the Rust suite deserialises with unknown fields refused. */
const wire: {
  note_create_request: Record<string, unknown>;
  batch_request: { notes: Array<Record<string, unknown>>; docs: Array<Record<string, unknown>> };
} = JSON.parse(readFileSync(resolve(process.cwd(), "../../fixtures/wire/sealed.json"), "utf8"));
/** Every field a note change may carry, from the fixture's fullest examples. */
const NOTE_CHANGE_KEYS = [...new Set(wire.batch_request.notes.flatMap((n) => Object.keys(n)))];

const batches = (server: FakeServer) =>
  server.calls.filter((c) => c.method === "POST" && c.path === "/notes/batch");

describe("sealed metadata", () => {
  let server: FakeServer;
  let transport: Transport;

  beforeEach(async () => {
    server = installFakeServer(KDF);
    transport = await unlocked();
  });

  afterEach(() => {
    transport.lock();
    vi.restoreAllMocks();
  });

  it("lists paths and frontmatter it opened itself, and stores none readable", async () => {
    await transport.notes.createNote({
      body: "b",
      path: "health/therapy notes",
      frontmatter: { status: "confidential" },
    });
    const [note] = await transport.notes.list();
    expect(note?.path).toBe("health/therapy notes");
    expect(note?.frontmatter).toEqual({ status: "confidential" });
    for (const secret of ["health", "therapy", "confidential"]) {
      expect(server.stored()).not.toContain(secret);
    }
  });

  it("refuses a bad path or frontmatter before sending anything", async () => {
    const before = server.calls.length;
    await expect(transport.notes.createNote({ body: "x", path: "../escape" })).rejects.toThrow(
      ApiErrorResponse,
    );
    await expect(
      transport.notes.createNote({
        body: "x",
        frontmatter: { nested: { not: "allowed" } } as never,
      }),
    ).rejects.toThrow(ApiErrorResponse);
    expect(server.calls.slice(before).filter((c) => c.path === "/notes")).toHaveLength(0);
  });

  it("hides a note whose metadata was moved from another note's row", async () => {
    const a = await transport.notes.createNote({ body: "a", path: "diary/real title" });
    const b = await transport.notes.createNote({ body: "b", path: "work/plan" });
    // The server swaps the sealed titles between the two rows.
    const rowA = server.notes.get(a.note_id);
    const rowB = server.notes.get(b.note_id);
    if (!rowA || !rowB) throw new Error("seeded notes missing");
    [rowA.meta, rowB.meta] = [rowB.meta, rowA.meta];

    const listed = await transport.notes.list();
    // Neither opens under its new id, so neither shows a title the server chose.
    expect(listed.map((n) => n.path)).toEqual([]);
  });

  it("moves a folder, its subfolders and its rules in one batch", async () => {
    const a = await transport.notes.createNote({ body: "a", path: "work/plan" });
    const b = await transport.notes.createNote({ body: "b", path: "work/sub/deep" });
    const c = await transport.notes.createNote({ body: "c", path: "workshop/tools" });
    await transport.folders.dirs.create("work/empty");
    await transport.folders.settings.set("archive", "shared");
    await transport.folders.settings.set("work", "shared");

    const before = batches(server).length;
    await transport.folders.dirs.move("work", "archive/work");
    expect(batches(server).length - before).toBe(1);

    const paths = Object.fromEntries(
      (await transport.notes.list()).map((n) => [n.note_id, n.path]),
    );
    expect(paths).toEqual({
      [a.note_id]: "archive/work/plan",
      [b.note_id]: "archive/work/sub/deep",
      [c.note_id]: "workshop/tools",
    });
    const folders = (await transport.folders.dirs.list()).map((f) => f.folder_path);
    expect(folders).toEqual(expect.arrayContaining(["archive/work", "archive/work/empty"]));
    expect(folders).not.toContain("work/empty");
    expect(await transport.folders.settings.list()).toEqual([
      { folder_path: "archive", access: "shared", kind: "folder" },
      { folder_path: "archive/work", access: "shared", kind: "folder" },
    ]);
    for (const secret of ["archive", "workshop", "plan"]) {
      expect(server.stored()).not.toContain(secret);
    }
  });

  it("rewrites the frontmatter links a rename breaks, in the same batch", async () => {
    const plan = await transport.notes.createNote({ body: "a", path: "Launch plan" });
    const pricing = await transport.notes.createNote({
      body: "b",
      path: "Pricing",
      frontmatter: { project: "[\u005bLaunch plan#Goals|the plan]]", status: "draft" },
    });
    const still = await transport.notes.createNote({
      body: "c",
      path: "Other",
      frontmatter: { project: "[\u005bNowhere]]" },
    });

    const before = batches(server).length;
    await transport.notes.updateMetadata(plan.note_id, { path: "Go-live plan" });
    expect(batches(server).length - before).toBe(1);

    const byId = new Map((await transport.notes.list()).map((n) => [n.note_id, n]));
    expect(byId.get(pricing.note_id)?.frontmatter).toEqual({
      project: "[\u005bGo-live plan#Goals|the plan]]",
      status: "draft",
    });
    expect(byId.get(still.note_id)?.frontmatter).toEqual({ project: "[\u005bNowhere]]" });
  });

  it("rewrites the links a rename breaks in notes' text, never in code", async () => {
    const plan = await transport.notes.createNote({ body: "a", path: "Launch plan" });
    const body =
      "See [\u005bLaunch plan#Goals|the plan]] and `[\u005bLaunch plan]]`.\n\n- [\u005bOther]]\n\n![\u005bLaunch plan|300]]\n";
    const pricing = await transport.notes.createNote({ body, path: "Pricing" });
    const untouched = await transport.notes.createNote({ body: "no links", path: "Other" });

    await transport.notes.updateMetadata(plan.note_id, { path: "Go-live" });

    expect((await transport.notes.readBody(pricing.note_id, { fresh: true })).body).toBe(
      "See [\u005bGo-live#Goals|the plan]] and `[\u005bLaunch plan]]`.\n\n- [\u005bOther]]\n\n![\u005bGo-live|300]]\n",
    );
    expect((await transport.notes.readBody(untouched.note_id, { fresh: true })).body).toBe(
      "no links",
    );
    expect(server.stored()).not.toContain("Go-live");
  });

  it("reads the text of the notes asked for, for their links, and keeps it", async () => {
    const a = await transport.notes.createNote({ body: "see [\u005bB]]", path: "A" });
    const b = await transport.notes.createNote({ body: "plain", path: "B" });
    const texts = await transport.notes.textsForLinks([a.note_id]);
    expect([...texts.bodies]).toEqual([[a.note_id, "see [\u005bB]]"]]);
    expect(texts.complete).toBe(true);
    const reads = server.calls.length;
    const again = await transport.notes.textsForLinks([a.note_id, b.note_id]);
    expect(again.bodies.get(b.note_id)).toBe("plain");
    // Only the note not read yet is fetched, and the notes are not listed again.
    expect(server.calls.slice(reads).map((c) => c.method)).toEqual(["POST"]);
  });

  it("tells a note open in an editor of the text a move rewrote under it", async () => {
    const plan = await transport.notes.createNote({ body: "a", path: "Plan" });
    const open = await transport.notes.createNote({ body: "[[Plan]]", path: "Open" });
    const before = await transport.notes.readBody(open.note_id, { fresh: true });
    const taken: unknown[] = [];
    const release = registerOpenEditor(open.note_id, (relink, written) => {
      taken.push([relink("Plan"), written]);
    });
    await transport.notes.updateMetadata(plan.note_id, { path: "work/Plan B" });
    release();
    const after = await transport.notes.readBody(open.note_id, { fresh: true });
    expect(after.body).toBe("[[Plan B]]");
    const { snapshotId, body } = after;
    const written = expect.objectContaining({ from: before.snapshotId, snapshotId, body });
    expect(taken).toEqual([["Plan B", written]]);
  });

  /** Before the first POST to `path` goes out, `act`: its answer, or null to send it. */
  const beforeFirst = (path: string, act: () => Promise<Response | null>) => {
    let done = false;
    intercept(async (method, at) => {
      if (done || method !== "POST" || at !== path) return null;
      done = true;
      return act();
    });
  };

  it("works a text rewrite out again over a note that changed under it", async () => {
    const plan = await transport.notes.createNote({ body: "a", path: "Plan" });
    const other = await transport.notes.createNote({ body: "[[Plan]] one", path: "Other" });
    const second = await unlocked();
    beforeFirst("/notes/batch", async () => {
      const head = await second.notes.readBody(other.note_id, { fresh: true });
      await second.notes.patchBody(other.note_id, {
        body: "[[Plan]] two",
        previousSnapshotId: head.snapshotId,
        opCount: head.opCount + 1,
      });
      return null;
    });
    await transport.notes.updateMetadata(plan.note_id, { path: "Plan B" });
    second.lock();
    expect((await transport.notes.readBody(other.note_id, { fresh: true })).body).toBe(
      "[[Plan B]] two",
    );
  });

  // Links the person's own move cannot take are left as they are, and the person told:
  // the move is made as if nothing linked to the note.
  it.each<[string, string, number, boolean]>([
    ["linking notes cannot be read", "/notes/heads", 500, true],
    ["the batch is refused with them in it", "/notes/batch", 413, true],
    ["the batch is refused while they keep changing", "/notes/batch", 409, false],
    ["they are too much for one batch", "", 0, false],
  ])("still makes the person's move when %s", async (_why, path, status, once) => {
    const plan = await transport.notes.createNote({ body: "a", path: "Plan" });
    const big = `[[Plan]]${path === "" ? "x".repeat(24 * 1024 * 1024) : ""}`;
    const frontmatter = { of: "[[Plan]]" };
    const other = await transport.notes.createNote({ body: big, path: "Other", frontmatter });
    const small = await transport.notes.createNote({ body: "[[Plan]]", path: "Small" });
    transport.lock();
    transport = await unlocked();
    const code = status === 409 ? "conflict" : "invalid_input";
    const refuse = async () => json(status, { code, message: "no" });
    if (once) beforeFirst(path, refuse);
    else {
      intercept(async (_m, at, body) =>
        at === path && JSON.stringify(body).includes('"edited":true') ? refuse() : null,
      );
    }
    const moved = await transport.notes.updateMetadata(plan.note_id, { path: "Plan B" });
    expect(moved).toMatchObject({ path: "Plan B", linksLeft: true });
    const listed = new Map((await transport.notes.list()).map((n) => [n.note_id, n]));
    expect(listed.get(other.note_id)?.frontmatter).toEqual({ of: "[[Plan B]]" });
    expect((await transport.notes.readBody(other.note_id)).body).toBe(big);
    // What does fit goes with the move.
    const fits = path === "" ? "[[Plan B]]" : "[[Plan]]";
    expect((await transport.notes.readBody(small.note_id)).body).toBe(fits);
  });

  it("changes neither the path nor any link when the batch does not land", async () => {
    const plan = await transport.notes.createNote({ body: "a", path: "Plan" });
    const link = { body: "[[Plan]]", path: "Other", frontmatter: { of: "[[Plan]]" } };
    const other = await transport.notes.createNote(link);
    transport.lock();
    transport = await unlocked();
    beforeFirst("/notes/batch", async () => json(500, { code: "server_error", message: "down" }));
    const move = transport.notes.updateMetadata(plan.note_id, { path: "Plan B" });
    await expect(move).rejects.toThrow();
    const listed = new Map((await transport.notes.list()).map((n) => [n.note_id, n]));
    expect(listed.get(plan.note_id)?.path).toBe("Plan");
    expect(listed.get(other.note_id)?.frontmatter).toEqual({ of: "[[Plan]]" });
    expect((await transport.notes.readBody(other.note_id)).body).toBe("[[Plan]]");
  });

  // A note that will not open here, or that nothing new may be written to, would
  // stop every move if it counted, so it keeps its links and the person is told.
  it.each<[string, "text" | "of", "junk" | "older" | "held" | null, true | undefined, boolean?]>([
    ["every link follows", "text", null, undefined],
    ["a linking note's text will not open", "text", "junk", true],
    ["the same, as its folder moves", "text", "junk", true, true],
    // Served as it was before it was shared: private text, for a shared key.
    ["a linking note's text cannot be written", "text", "older", true],
    ["a linking note's frontmatter cannot be written", "of", "held", true],
  ])("says whether links were left behind: %s", async (_why, where, wrong, left, whole) => {
    const { createNote } = transport.notes;
    const plan = await createNote({ body: "a", path: "work/Plan" });
    const { note_id } = await createNote({
      path: "work/Other",
      body: where === "text" ? "[[Plan]]" : "",
      frontmatter: where === "of" ? { of: "[[Plan]]" } : {},
    });
    const row = server.notes.get(note_id) as { snapshot: { payload: string } };
    const asPrivate = row.snapshot;
    await transport.folders.settings.set("work", "shared");
    if (wrong === "older") row.snapshot = asPrivate;
    if (wrong === "junk" || wrong === "held") row.snapshot = { ...row.snapshot, payload: "AQID" };
    transport.lock();
    transport = await unlocked();
    if (wrong === "held") await transport.folders.settings.set("work", "private");
    const { notes, folders } = transport;
    const written = whole
      ? await folders.dirs.move("work", "home")
      : await notes.updateMetadata(plan.note_id, { path: "work/Plan B" });
    expect(written.linksLeft).toBe(left);
  });

  it("moves a note hundreds of others link to in one batch", async () => {
    const plan = await transport.notes.createNote({ body: "a", path: "Plan" });
    const linking: string[] = [];
    for (let i = 0; i < 450; i++) {
      const made = await transport.notes.createNote({ body: "[[Plan]]", path: `n/${i}` });
      linking.push(made.note_id);
    }
    const sent = server.calls.length;
    await transport.notes.updateMetadata(plan.note_id, { path: "Plan B" });
    const writes = server.calls.slice(sent).filter((c) => c.path !== "/notes/heads");
    expect(writes.filter((c) => c.method !== "GET").map((c) => c.path)).toEqual(["/notes/batch"]);
    const { bodies } = await transport.notes.textsForLinks(linking);
    expect([...new Set(bodies.values())]).toEqual(["[[Plan B]]"]);
  });

  it("rewrites links into a folder that moves, and leaves ones that still resolve", async () => {
    await transport.notes.createNote({ body: "root", path: "Plan" });
    await transport.notes.createNote({ body: "a", path: "work/Plan" });
    await transport.notes.createNote({ body: "u", path: "work/Unique" });
    const r = await transport.notes.createNote({
      body: "r",
      path: "home/R",
      frontmatter: { project: "[\u005bwork/Plan]]", related: ["[\u005bUnique]]"] },
    });

    await transport.folders.dirs.move("work", "jobs");

    const after = (await transport.notes.list()).find((n) => n.note_id === r.note_id);
    expect(after?.frontmatter).toEqual({
      project: "[\u005bjobs/Plan]]",
      related: ["[\u005bUnique]]"],
    });
  });

  it("gives a restored note back the links to its name", async () => {
    const a = await transport.notes.createNote({ body: "a", path: "a/Plan" });
    await transport.notes.createNote({ body: "z", path: "zz/Plan" });
    const r = await transport.notes.createNote({
      body: "r",
      path: "Pricing",
      frontmatter: { project: "[\u005bPlan]]" },
    });
    await transport.notes.delete(a.note_id);

    await transport.notes.restore(a.note_id);

    const after = (await transport.notes.list()).find((n) => n.note_id === r.note_id);
    expect(after?.frontmatter).toEqual({ project: "[\u005bPlan]]" });
  });

  it("never writes a private note's path into a note agents can read", async () => {
    await transport.folders.settings.set("work", "shared");
    await transport.notes.createNote({ body: "h", path: "health/Plan" });
    await transport.notes.createNote({ body: "p", path: "projects/Plan" });
    const diet = await transport.notes.createNote({ body: "d", path: "health/Diet" });
    const shared = await transport.notes.createNote({
      body: "r",
      path: "work/R",
      frontmatter: { project: "[\u005bPlan]]", related: ["[\u005bDiet]]"] },
    });
    const own = await transport.notes.createNote({
      body: "s",
      path: "notes/S",
      frontmatter: { project: "[\u005bPlan]]" },
    });

    // "Plan" now names projects/Plan, so only the path reaches the moved one.
    await transport.folders.dirs.move("health", "private/health");
    // "Diet" is unique, so its new bare name is enough.
    await transport.notes.updateMetadata(diet.note_id, { path: "private/health/Food" });

    const byId = new Map((await transport.notes.list()).map((n) => [n.note_id, n]));
    expect(byId.get(shared.note_id)?.frontmatter).toEqual({
      project: "[\u005bPlan]]",
      related: ["[\u005bFood]]"],
    });
    expect(byId.get(own.note_id)?.frontmatter).toEqual({
      project: "[\u005bprivate/health/Plan]]",
    });
  });

  it("never writes a private note's path into text agents can read", async () => {
    await transport.folders.settings.set("work", "shared");
    await transport.notes.createNote({ body: "h", path: "health/Plan" });
    await transport.notes.createNote({ body: "p", path: "projects/Plan" });
    const diet = await transport.notes.createNote({ body: "d", path: "health/Diet" });
    const shared = await transport.notes.createNote({
      body: "See [\u005bPlan]] and [\u005bDiet#Goals|the diet]].",
      path: "work/R",
    });
    const own = await transport.notes.createNote({ body: "See [\u005bPlan]].", path: "notes/S" });
    const open = await transport.notes.createNote({ body: "[\u005bPlan]]", path: "work/Open" });
    const taken: string[] = [];
    const release = registerOpenEditor(open.note_id, (relink) => {
      taken.push(relink("Plan") ?? "kept");
    });
    try {
      // "Plan" now names projects/Plan, so only the path reaches the moved one.
      await transport.folders.dirs.move("health", "private/health");
      // "Diet" is unique, so its new bare name is enough.
      await transport.notes.updateMetadata(diet.note_id, { path: "private/health/Food" });
    } finally {
      release();
    }

    expect((await transport.notes.readBody(shared.note_id, { fresh: true })).body).toBe(
      "See [\u005bPlan]] and [\u005bFood#Goals|the diet]].",
    );
    expect((await transport.notes.readBody(own.note_id, { fresh: true })).body).toBe(
      "See [\u005bprivate/health/Plan]].",
    );
    // The note open in an editor, with typing maybe unsaved, is given the
    // same answer: its link is left as it was.
    expect(taken).not.toContain("private/health/Plan");
    expect(taken[0]).toBe("kept");
  });

  it("plans a folder move's links with the rules that hold its notes private", async () => {
    await transport.folders.settings.set("work", "shared");
    // A note rule with no note under it yet: the moved note would land on it,
    // and only the hold the move adds keeps that note private.
    await transport.folders.settings.set("work/health/Plan", "shared", "file");
    const plan = await transport.notes.createNote({ body: "h", path: "health/Plan" });
    await transport.notes.createNote({ body: "p", path: "projects/Plan" });
    const shared = await transport.notes.createNote({
      body: "r",
      path: "work/R",
      frontmatter: { project: "[[Plan]]" },
    });

    await transport.folders.dirs.move("health", "work/health");

    const byId = new Map((await transport.notes.list()).map((n) => [n.note_id, n]));
    expect(server.notes.get(plan.note_id)?.access).toBe("private");
    expect(byId.get(shared.note_id)?.frontmatter).toEqual({ project: "[[Plan]]" });
  });

  it("plans filed notes' links with the rules that hold them private", async () => {
    await transport.folders.settings.set("work", "shared");
    await transport.notes.createNote({ body: "a", path: "a/Plan" });
    await transport.notes.createNote({ body: "w", path: "work/Plan" });
    // Unfiled, "Plan" reaches a/Plan; filed in work, it would reach work/Plan.
    const loose = await transport.notes.createNote({
      body: "n",
      path: "N",
      frontmatter: { project: "[[Plan]]" },
    });
    await transport.notes.updateMetadata(loose.note_id, { path: null });

    await transport.folders.dirs.fileUnfiled("work");

    const after = (await transport.notes.list()).find((n) => n.note_id === loose.note_id);
    // Filed private, so the path it needs is its own business.
    expect(server.notes.get(loose.note_id)?.access).toBe("private");
    expect(after?.frontmatter).toEqual({ project: "[[a/Plan]]" });
  });

  it("leaves the id where a note agents can read links to a private one", async () => {
    await transport.folders.settings.set("work", "shared");
    const plan = await transport.notes.createNote({ body: "a", path: "private/health/Plan" });
    const shared = await transport.notes.createNote({
      body: "r",
      path: "work/R",
      frontmatter: { project: plan.note_id },
    });
    const own = await transport.notes.createNote({
      body: "s",
      path: "notes/S",
      frontmatter: { project: plan.note_id },
    });

    expect(await transport.notes.migrateIdLinks()).toBe(true);
    const byId = new Map((await transport.notes.list()).map((n) => [n.note_id, n]));
    expect(byId.get(shared.note_id)?.frontmatter).toEqual({ project: plan.note_id });
    expect(byId.get(own.note_id)?.frontmatter).toEqual({ project: "[\u005bPlan]]" });
  });

  it("turns frontmatter ids of live notes into links by name, once", async () => {
    const plan = await transport.notes.createNote({ body: "a", path: "Launch plan" });
    const gone = await transport.notes.createNote({ body: "g", path: "Gone" });
    await transport.notes.delete(gone.note_id);
    const pricing = await transport.notes.createNote({
      body: "b",
      path: "Pricing",
      frontmatter: { project: plan.note_id, related: [plan.note_id, "x"], parent: gone.note_id },
    });

    expect(await transport.notes.migrateIdLinks()).toBe(true);
    const after = (await transport.notes.list()).find((n) => n.note_id === pricing.note_id);
    expect(after?.frontmatter).toEqual({
      project: "[\u005bLaunch plan]]",
      related: ["[\u005bLaunch plan]]", "x"],
      parent: gone.note_id,
    });

    const before = batches(server).length;
    expect(await transport.notes.migrateIdLinks()).toBe(false);
    expect(server.stored()).not.toContain("Launch plan");
    expect(batches(server).length - before).toBeLessThanOrEqual(1);
  });

  it("refuses a move onto an occupied folder the way the server used to", async () => {
    await transport.notes.createNote({ body: "a", path: "work/plan" });
    await transport.notes.createNote({ body: "b", path: "home/list" });
    const err = await transport.folders.dirs.move("work", "home").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiErrorResponse);
    expect((err as ApiErrorResponse).status).toBe(409);
  });

  it("re-plans and succeeds when another device changed a note in between", async () => {
    const note = await transport.notes.createNote({ body: "a", path: "inbox/one" });
    await transport.notes.list();
    server.bumpVersion(note.note_id);

    const updated = await transport.notes.updateMetadata(note.note_id, { path: "inbox/two" });
    expect(updated.path).toBe("inbox/two");
    const conflicts = server.calls.filter((c) => c.path === "/notes/batch").length;
    expect(conflicts).toBeGreaterThanOrEqual(2);
  });

  it("keeps each note's effective access level in step with the rules", async () => {
    const inside = await transport.notes.createNote({ body: "a", path: "shared/one" });
    const outside = await transport.notes.createNote({ body: "b", path: "private/two" });
    await transport.folders.settings.set("shared", "trusted");
    expect(server.notes.get(inside.note_id)?.access).toBe("trusted");
    expect(server.notes.get(outside.note_id)?.access).toBe("private");

    // A new note filed into the folder starts at the folder's level.
    const later = await transport.notes.createNote({ body: "c", path: "shared/three" });
    expect(server.notes.get(later.note_id)?.access).toBe("trusted");

    // Moving it out takes the level with the rule, not with the note.
    await transport.notes.updateMetadata(later.note_id, { path: "private/three" });
    expect(server.notes.get(later.note_id)?.access).toBe("private");

    // A note held back inside the shared folder.
    await transport.folders.settings.set("shared/one", "private", "file");
    expect(server.notes.get(inside.note_id)?.access).toBe("private");
  });

  it("names the rules' version whenever it writes a level, and re-plans if they moved", async () => {
    const note = await transport.notes.createNote({ body: "a", path: "diary/one" });
    await transport.folders.settings.set("diary", "shared");
    // Another device rewrites the rules after this write read them.
    const spy = globalThis.fetch as unknown as MockInstance<typeof fetch>;
    const inner = spy.getMockImplementation();
    if (!inner) throw new Error("fake server not installed");
    let moved = false;
    spy.mockImplementation(async (input, init) => {
      const res = await inner(input, init);
      if (!moved && new URL(String(input)).pathname.endsWith("/vault-docs")) {
        moved = true;
        // Another device rewrites them: the document moves on, at its own number.
        const doc = server.docs.get("access_rules");
        if (doc) {
          server.docs.set(
            "access_rules",
            await reboundDoc(server, SECRET, "access_rules", doc, doc.version + 1),
          );
        }
      }
      return res;
    });

    // Moving the note out of the folder changes its level, so the batch names
    // the rules it used. The stale version is refused and the move re-planned.
    await transport.notes.updateMetadata(note.note_id, { path: "elsewhere/one" });
    const sent = server.calls.filter((c) => c.path === "/notes/batch").slice(-2);
    expect(sent[0]?.body?.doc_checks).toEqual([{ name: "access_rules", expected_version: 1 }]);
    expect(sent[1]?.body?.doc_checks).toEqual([{ name: "access_rules", expected_version: 2 }]);
    expect(server.notes.get(note.note_id)?.access).toBe("private");
  });

  /** Make `folder` `from`, then `to`, then serve the rules from before `to`
   *  again: a server that restored an older `access_rules` document. */
  async function replayRules(folder: string, from: "shared" | "trusted", to: Access | null) {
    await transport.folders.settings.set(folder, from);
    const before = server.docs.get("access_rules");
    if (!before) throw new Error("no rules document");
    await transport.folders.settings.set(folder, to);
    server.docs.set("access_rules", { ...before });
  }
  /** Long enough for the access check a list starts in the background. */
  const settle = () => new Promise((r) => setTimeout(r, 200));

  it("a replayed rules document does not re-share a note", async () => {
    const note = await transport.notes.createNote({ body: "was shared once", path: "work/a" });
    await replayRules("work", "shared", null);

    await transport.notes.list();
    await settle();
    await transport.notes.list();
    await settle();

    expect(server.notes.get(note.note_id)).toMatchObject({ access: "private", seal_key: 0 });
  });

  it("an unrelated edit under replayed rules does not re-share either", async () => {
    const note = await transport.notes.createNote({ body: "x", path: "work/a" });
    const other = await transport.notes.createNote({ body: "y", path: "misc/b" });
    await replayRules("work", "shared", null);
    transport.lock();
    transport = await unlocked();

    await transport.notes.list();
    await transport.folders.dirs.create("elsewhere");
    // An edit to the note itself that leaves it where it is.
    await transport.notes.updateMetadata(note.note_id, { frontmatter: { tags: ["kept"] } });
    await settle();

    expect(server.notes.get(note.note_id)).toMatchObject({ access: "private", seal_key: 0 });
    expect(server.notes.get(other.note_id)?.seal_key).toBe(0);
  });

  it("a replayed rules document does not raise a shared note to trusted", async () => {
    const note = await transport.notes.createNote({ body: "x", path: "work/a" });
    await replayRules("work", "trusted", "shared");
    expect(server.notes.get(note.note_id)?.access).toBe("shared");

    await transport.notes.list();
    await settle();
    // Older than this page's mark, so nothing goes on a shared row (O1).
    await expect(
      transport.notes.updateMetadata(note.note_id, { frontmatter: { tags: ["kept"] } }),
    ).rejects.toThrow(/older shared key/);
    await settle();

    expect(server.notes.get(note.note_id)?.access).toBe("shared");
  });

  it("shares a note when the person clears the private level holding it back", async () => {
    await transport.folders.settings.set("work", "shared");
    const note = await transport.notes.createNote({ body: "x", path: "work/a" });
    await transport.folders.settings.set("work/a", "private", "file");
    expect(server.notes.get(note.note_id)).toMatchObject({ access: "private", seal_key: 0 });

    await transport.folders.settings.set("work/a", null, "file");

    expect(server.notes.get(note.note_id)).toMatchObject({ access: "shared", seal_key: 1 });
  });

  it("under replayed rules, moving an unrelated folder does not re-share a note", async () => {
    const note = await transport.notes.createNote({ body: "x", path: "work/a" });
    await transport.notes.createNote({ body: "y", path: "misc/b" });
    await replayRules("work", "shared", null);
    transport.lock();
    transport = await unlocked();
    await transport.notes.list();
    await settle();

    await transport.folders.dirs.move("misc", "misc2");

    expect(server.notes.get(note.note_id)).toMatchObject({ access: "private", seal_key: 0 });
  });

  it("under replayed rules, sharing another folder does not re-share a note", async () => {
    const note = await transport.notes.createNote({ body: "x", path: "work/a" });
    await replayRules("work", "shared", null);
    transport.lock();
    transport = await unlocked();
    await transport.notes.list();
    await settle();

    await transport.folders.settings.set("other", "shared");

    expect(server.notes.get(note.note_id)).toMatchObject({ access: "private", seal_key: 0 });
  });

  it("a note the server lists as shared stays on the content key", async () => {
    const note = await transport.notes.createNote({ body: "x", path: "work/a" });
    await replayRules("work", "shared", null);
    const row = server.notes.get(note.note_id);
    if (!row) throw new Error("no row");
    row.access = "shared";
    transport.lock();
    transport = await unlocked();
    await transport.notes.list();
    await settle();

    await transport.folders.dirs.create("elsewhere");
    await settle();

    expect(server.notes.get(note.note_id)?.seal_key).toBe(0);
  });

  it("sharing a folder again shares a note left private in it", async () => {
    await transport.folders.settings.set("work", "shared");
    const shared = server.docs.get("access_rules");
    if (!shared) throw new Error("no rules document");
    await transport.folders.settings.set("work", null);
    const note = await transport.notes.createNote({ body: "x", path: "work/a" });
    // Rules that call `work` shared while the note stays private, as a
    // second tab's race leaves them.
    const version = server.docs.get("access_rules")?.version ?? 1;
    server.docs.set(
      "access_rules",
      await reboundDoc(server, SECRET, "access_rules", shared, version),
    );
    await transport.notes.list();
    await settle();

    await transport.folders.settings.set("work", "shared");

    expect(server.notes.get(note.note_id)).toMatchObject({ access: "shared", seal_key: 1 });
  });

  it("renaming a note in place under replayed rules does not re-share it", async () => {
    const note = await transport.notes.createNote({ body: "x", path: "work/a" });
    await replayRules("work", "shared", null);
    transport.lock();
    transport = await unlocked();
    await transport.notes.list();
    await settle();

    await transport.notes.updateMetadata(note.note_id, { path: "work/a-renamed" });

    expect(server.notes.get(note.note_id)).toMatchObject({ access: "private", seal_key: 0 });
  });

  it("making a parent private does not apply a replayed rule inside it", async () => {
    const note = await transport.notes.createNote({ body: "x", path: "work/sub/x" });
    await replayRules("work/sub", "shared", null);
    transport.lock();
    transport = await unlocked();
    await transport.notes.list();
    await settle();

    await transport.folders.settings.set("work", null);

    expect(server.notes.get(note.note_id)).toMatchObject({ access: "private", seal_key: 0 });
  });

  it("sharing a parent does not apply a replayed trusted rule inside it", async () => {
    const note = await transport.notes.createNote({ body: "x", path: "work/sub/x" });
    await replayRules("work/sub", "trusted", null);
    transport.lock();
    transport = await unlocked();
    await transport.notes.list();
    await settle();

    await transport.folders.settings.set("work", "shared");

    expect(server.notes.get(note.note_id)?.access).not.toBe("trusted");
  });

  it("a note trashed before its folder was shared comes back private", async () => {
    const note = await transport.notes.createNote({ body: "x", path: "work/a" });
    await transport.notes.delete(note.note_id);
    await transport.folders.settings.set("work", "shared");

    await transport.notes.restore(note.note_id);

    expect(server.notes.get(note.note_id)).toMatchObject({
      access: "private",
      seal_key: 0,
      deleted_at: null,
    });
  });

  it("a folder trashed before it was shared brings its notes back private", async () => {
    const note = await transport.notes.createNote({ body: "x", path: "work/a" });
    await transport.folders.dirs.delete("work");
    await transport.folders.settings.set("work", "shared");

    await transport.folders.dirs.restore("work");

    expect(server.notes.get(note.note_id)).toMatchObject({ access: "private", seal_key: 0 });
  });

  it("trashes and restores a folder with its notes", async () => {
    const a = await transport.notes.createNote({ body: "a", path: "old/one" });
    await transport.folders.dirs.delete("old");
    expect(server.notes.get(a.note_id)?.deleted_at).not.toBeNull();
    expect((await transport.folders.dirs.list({ include_deleted: true }))[0]?.deleted_at).not.toBe(
      null,
    );
    await transport.folders.dirs.restore("old");
    expect(server.notes.get(a.note_id)?.deleted_at).toBeNull();
  });

  it("sends batches and creates in exactly the shape the server deserialises", async () => {
    const note = await transport.notes.createNote({ body: "a", path: "x/y" });
    await transport.folders.settings.set("x", "shared");
    await transport.notes.delete(note.note_id);
    const create = server.calls.find((c) => c.method === "POST" && c.path === "/notes");
    expect(Object.keys(create?.body ?? {}).sort()).toEqual(
      Object.keys(wire.note_create_request).sort(),
    );
    for (const call of batches(server)) {
      for (const change of (call.body?.notes as object[] | undefined) ?? []) {
        for (const key of Object.keys(change)) expect(NOTE_CHANGE_KEYS).toContain(key);
      }
      for (const doc of (call.body?.docs as object[] | undefined) ?? []) {
        expect(Object.keys(doc).sort()).toEqual(
          Object.keys(wire.batch_request.docs[0] ?? {}).sort(),
        );
      }
    }
  });

  it("seals an import's marker with the note and keeps it through later edits", async () => {
    const imported = await transport.notes.createNote({
      body: "b",
      path: "inbox/from elsewhere",
      imported: true,
    });
    const made = await transport.notes.createNote({ body: "b", path: "inbox/made here" });
    expect(imported.imported).toBe(true);
    expect(made).not.toHaveProperty("imported");
    // Not something the server can read or keep a column of.
    expect(server.stored()).not.toContain("imported");
    const create = server.calls.find((c) => c.method === "POST" && c.path === "/notes");
    expect(Object.keys(create?.body ?? {}).sort()).toEqual(
      Object.keys(wire.note_create_request).sort(),
    );

    await transport.notes.updateMetadata(imported.note_id, {
      path: "work/renamed",
      frontmatter: { status: "done" },
    });
    await transport.folders.settings.set("work", "shared");
    const listed = new Map((await transport.notes.list()).map((n) => [n.note_id, n]));
    expect(listed.get(imported.note_id)?.imported).toBe(true);
    expect(listed.get(made.note_id)).not.toHaveProperty("imported");
  });

  it("searches titles, frontmatter and bodies without sending the query", async () => {
    const byBody = await transport.notes.createNote({ body: "the zebra crossing", path: "misc/a" });
    const byTitle = await transport.notes.createNote({ body: "nothing here", path: "zebra notes" });
    await transport.notes.createNote({ body: "unrelated", path: "misc/b" });

    const results = await transport.notes.search("zebra");
    expect(results.notes.map((n) => n.note_id)).toEqual([byTitle.note_id, byBody.note_id]);
    expect(server.calls.some((c) => c.path.includes("search"))).toBe(false);
    expect(JSON.stringify(server.calls)).not.toContain("zebra");
  });
});

describe("notes a bridge filed", () => {
  let server: FakeServer;
  let transport: Transport;

  beforeEach(async () => {
    server = installFakeServer(KDF);
    transport = await unlocked();
  });

  afterEach(() => {
    transport.lock();
    vi.restoreAllMocks();
  });

  /** A note as a bridge's auto-accepted `apply` leaves it: listed trusted,
   *  under the shared key, with its origin, and not yet confirmed. The server
   *  marks a note unconfirmed only on that path, so the flag is the trace of
   *  the auto-accepted proposal that created it. `folder` is trusted only
   *  while they are written, then the rules go back behind the browser's
   *  back: the bridge's word is all the server had. */
  async function bridgeNotes(folder: string, paths: ReadonlyArray<string>): Promise<string[]> {
    const before = { ...(server.docs.get("access_rules") as { payload: string; version: number }) };
    await transport.folders.settings.set(folder, "trusted");
    const ids: string[] = [];
    for (const path of paths) {
      ids.push((await transport.notes.createNote({ body: "agent text", path })).note_id);
    }
    const now = server.docs.get("access_rules") as { payload: string; version: number };
    server.docs.set(
      "access_rules",
      await reboundDoc(server, SECRET, "access_rules", before, now.version + 1),
    );
    for (const id of ids) {
      server.markBridgeCreated(id);
      expect(server.notes.get(id)).toMatchObject({ access: "trusted", seal_key: 1 });
    }
    transport.lock();
    transport = await unlocked();
    return ids;
  }

  /** A bridge note under a private folder whose head will not open: the
   *  server only checks a bridge payload's length. */
  async function unopenableBridgeNote(): Promise<string> {
    await transport.folders.settings.set("journal", "private");
    const [id] = (await bridgeNotes("journal", ["journal/x"])) as [string];
    const row = server.notes.get(id);
    if (!row) throw new Error("note missing");
    row.snapshot = { ...row.snapshot, payload: "bm90IGFuIGVudmVsb3Bl" };
    return id;
  }

  it("lets other changes land when a bridge note's head cannot be opened", async () => {
    const mine = await transport.notes.createNote({ body: "my plan", path: "work/plan" });
    const bad = await unopenableBridgeNote();

    await transport.folders.settings.set("work", "shared");

    expect(server.notes.get(mine.note_id)).toMatchObject({ access: "shared", seal_key: 1 });
    // Left where it was, at its level and key, until the person removes it.
    expect(server.notes.get(bad)).toMatchObject({
      access: "trusted",
      seal_key: 1,
      deleted_at: null,
      level_confirmed: false,
    });
    const listed = (await transport.notes.list()).find((n) => n.note_id === bad);
    expect(listed).toMatchObject({ landed_outside_trusted: true, unreadable: true });
    // Keep cannot settle it without opening it; only that note is refused.
    await expect(transport.notes.keep(bad)).rejects.toThrow(/could not be opened/);
    await transport.notes.updateMetadata(mine.note_id, { path: "work/plan b" });
    expect(server.notes.get(bad)).toMatchObject({ access: "trusted", seal_key: 1 });
  });

  it("removes a bridge note whose head cannot be opened", async () => {
    const bad = await unopenableBridgeNote();
    await transport.folders.settings.set("work", "shared");

    await transport.notes.delete(bad);

    expect(server.notes.get(bad)?.deleted_at).not.toBeNull();
    const after = await transport.notes.list();
    expect(after.some((n) => n.landed_outside_trusted)).toBe(false);
  });

  it("an un-share it cannot finish for one note of the person's own leaves that note, and is tried again", async () => {
    const note = await transport.notes.createNote({ body: "secret plan", path: "work/a" });
    await transport.folders.settings.set("work", "shared");
    // The server serves this tab a head it cannot open, once, during the un-share.
    const row = server.notes.get(note.note_id);
    if (!row) throw new Error("note missing");
    const good = row.snapshot;
    row.snapshot = { ...good, payload: "bm90IGFuIGVudmVsb3Bl" };

    await transport.folders.settings.set("work", null);

    expect(server.notes.get(note.note_id)).toMatchObject({ access: "shared", seal_key: 1 });
    expect((await transport.notes.list()).find((n) => n.note_id === note.note_id)).toMatchObject({
      unreadable: true,
    });

    row.snapshot = good;
    await vi.waitFor(() =>
      expect(server.notes.get(note.note_id)).toMatchObject({ access: "private", seal_key: 0 }),
    );
    const listed = await transport.notes.list();
    expect(listed.find((n) => n.note_id === note.note_id)?.unreadable).toBeUndefined();
  });

  it("a revoke names a bridge note it cannot move to the new key; Remove lets it finish", async () => {
    await transport.notes.createNote({ body: "shared", path: "work/a" });
    await transport.folders.settings.set("work", "shared");
    const bad = await unopenableBridgeNote();
    await transport.notes.list();
    await approveBridge(server, transport, 0x31, "breq_1");
    await approveBridge(server, transport, 0x32, "breq_2");

    await expect(transport.bridges.revoke(server.bridges[1]?.bridge_id ?? "")).rejects.toThrow(
      /"journal\/x" could not be opened to move it to the new key/,
    );
    expect(server.sharedKeyVersion()).toBe(1);
    // Private work goes on while the rotation is owed.
    await transport.notes.createNote({ body: "private", path: "home/p" });

    await transport.notes.delete(bad);
    expect(server.notes.get(bad)?.deleted_at).not.toBeNull();
    const shared = await transport.notes.createNote({ body: "shared", path: "work/b" });
    expect(server.sharedKeyVersion()).toBe(2);
    expect(server.notes.get(shared.note_id)?.seal_key).toBe(2);
  });

  it("seals nothing new under a shared key for a note it could not take back", async () => {
    const note = await transport.notes.createNote({ body: "secret plan", path: "work/a" });
    await transport.folders.settings.set("work", "shared");
    const opened = await transport.notes.readBody(note.note_id);
    // The server marks the note as filed by a bridge and serves a head this
    // tab cannot open, once, during the un-share.
    server.markBridgeCreated(note.note_id);
    await transport.notes.list();
    const row = server.notes.get(note.note_id);
    if (!row) throw new Error("note missing");
    const good = row.snapshot;
    row.snapshot = { ...good, payload: "bm90IGFuIGVudmVsb3Bl" };
    await transport.folders.settings.set("work", null);
    row.snapshot = good;
    expect(server.notes.get(note.note_id)).toMatchObject({ access: "shared", seal_key: 1 });
    const listed = (await transport.notes.list()).find((n) => n.note_id === note.note_id);
    expect(listed).toMatchObject({ unreadable: true });

    await transport.notes
      .patchBody(note.note_id, {
        body: "new private text",
        opCount: opened.opCount + 1,
        previousSnapshotId: opened.snapshotId,
      })
      .catch(() => undefined);

    const saves = server.calls
      .filter((c) => c.method === "PATCH" && c.path === `/notes/${note.note_id}`)
      .map((c) => (c.body?.snapshot as { seal_key: number }).seal_key);
    expect(saves).not.toContain(1);
  });

  it("demotes a note that landed outside a trusted folder and holds it for the user", async () => {
    await transport.folders.settings.set("inbox", "trusted");
    await transport.folders.settings.set("journal", "private");
    const [kept, removed] = (await bridgeNotes("journal", [
      "journal/2026-10-29",
      "journal/2026-10-30",
    ])) as [string, string];

    const listed = await transport.notes.list();
    expect(listed.find((n) => n.note_id === kept)?.landed_outside_trusted).toBe(true);
    await vi.waitFor(() => expect(server.notes.get(kept)?.access).toBe("private"));
    await vi.waitFor(() => expect(server.notes.get(removed)?.access).toBe("private"));
    expect(server.notes.get(kept)).toMatchObject({
      seal_key: 0,
      deleted_at: null,
      level_confirmed: false,
    });
    // Still flagged on the next list: demoting it did not settle it.
    const again = await transport.notes.list();
    expect(
      again
        .filter((n) => n.landed_outside_trusted)
        .map((n) => n.note_id)
        .sort(),
    ).toEqual([kept, removed].sort());

    // Keep: where it is, at the level its folder gives it, and settled.
    await transport.notes.keep(kept);
    expect(server.notes.get(kept)).toMatchObject({
      access: "private",
      deleted_at: null,
      level_confirmed: true,
    });
    // Remove: to the trash, not deleted for good.
    await transport.notes.delete(removed);
    expect(server.notes.get(removed)?.deleted_at).not.toBeNull();
    const after = await transport.notes.list({ include_deleted: true });
    expect(after.some((n) => n.landed_outside_trusted)).toBe(false);
  });

  it("confirms a note that really is in a trusted folder, though its level agrees", async () => {
    await transport.folders.settings.set("inbox", "trusted");
    const [id] = (await bridgeNotes("inbox", ["inbox/from the agent"])) as [string];

    const listed = await transport.notes.list();
    expect(listed.find((n) => n.note_id === id)?.landed_outside_trusted).toBeUndefined();
    await vi.waitFor(() => expect(server.notes.get(id)?.level_confirmed).toBe(true));
    expect(server.notes.get(id)).toMatchObject({ access: "trusted", seal_key: 1 });
  });
});
