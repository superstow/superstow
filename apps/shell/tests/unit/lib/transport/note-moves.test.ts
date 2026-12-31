/**
 * An agent's proposal to move or rename a note, as the web transport shows,
 * accepts and undoes it. Every one waits for the person; the note, the links to it
 * and the proposal change together or not at all.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Access, Proposal } from "@/lib/api/types";
import {
  adForMoveMeta,
  adForNoteMeta,
  adForProposal,
  encryptEnvelope,
  sharedKeyFor,
} from "@/lib/crypto";
import { EMPTY_META, serialiseMeta } from "@/lib/notes/sealed-meta";
import type { Transport } from "@/lib/transport/types";
import { type FakeServer, installFakeServer } from "./fake-server";
import {
  approveBridge,
  contentKey,
  intercept,
  json,
  TEST_KDF,
  unlockedHttpTransport,
} from "./harness";

const MOVE = "prop_move";

describe("an agent's move", () => {
  let server: FakeServer;
  let transport: Transport;
  let bridgeId: string;
  let plan: string;
  let diary: string;

  /** Trusted `inbox`, shared `work` and `team`, private `diary`; the note `inbox/plan`,
   *  which a private note links to in its text and in its frontmatter. */
  beforeEach(async () => {
    server = installFakeServer(TEST_KDF);
    transport = await unlockedHttpTransport();
    const { createNote } = transport.notes;
    plan = (await createNote({ body: "the plan", path: "inbox/plan" })).note_id;
    const linking = { path: "diary/today", frontmatter: { about: "[[inbox/plan]]" } };
    diary = (await createNote({ ...linking, body: "See [[inbox/plan|it]]." })).note_id;
    for (const [folder, level] of [
      ["inbox", "trusted"],
      ["work", "shared"],
      ["team", "shared"],
      ["diary", "private"],
    ] as const) {
      await transport.folders.settings.set(folder, level);
    }
    bridgeId = (await approveBridge(server, transport, 0x71, "laptop")).bridge_id;
  });

  afterEach(() => {
    transport.lock();
    vi.restoreAllMocks();
  });

  /** File a move of the plan as a bridge does, with `sealed` over what it seals. */
  async function file(
    to: unknown,
    sealed: Record<string, unknown> = {},
    version = server.sharedKeyVersion(),
  ) {
    const key = sharedKeyFor(await contentKey(server), version);
    const seal = (text: string, ad: Uint8Array) => encryptEnvelope(text, key, ad);
    const meta = { v: 1, from: "inbox/plan", to, summary: "tidying", target: plan, base: "s1" };
    server.waiting.push({
      proposal_id: MOVE,
      target_note_id: plan,
      pairing_id: bridgeId,
      base_snapshot_id: "s1",
      nonce: "",
      associated_data: "",
      status: "pending",
      created_at: "2026-11-25T00:00:00Z",
      resolved_at: null,
      resolution_reason_ciphertext: null,
      seal_key: version,
      body_ciphertext: seal("moves", adForProposal(MOVE, bridgeId)),
      meta: seal(JSON.stringify({ ...meta, ...sealed }), adForMoveMeta(MOVE)),
      move: {},
      hints: [],
    });
  }

  const queue = () => transport.proposals.list("pending");
  const listed = async () => (await queue())[0] as Proposal;
  const inHistory = async () => (await transport.proposals.list("resolved"))[0];
  const accept = (proposal: Proposal, path?: string) =>
    transport.proposals.accept(
      { proposal, body: "moves", badge: "move", pairingLabel: "laptop" },
      path === undefined ? undefined : { path },
    );
  /** Where the plan is, its level, and what the private note says of it. */
  async function state() {
    const notes = await transport.notes.list();
    const at = notes.find((n) => n.note_id === plan);
    return {
      path: at?.path,
      access: server.notes.get(plan)?.access,
      about: notes.find((n) => n.note_id === diary)?.frontmatter.about,
      text: (await transport.notes.readBody(diary, { fresh: true })).body,
    };
  }
  const BEFORE = {
    path: "inbox/plan",
    access: "trusted" as Access,
    about: "[[inbox/plan]]",
    text: "See [[inbox/plan|it]].",
  };
  const elsewhere = (path: string) => async () => {
    await transport.notes.updateMetadata(plan, { path });
  };

  it("moves nothing until accepted, even at the same level", async () => {
    await file("inbox/sub/renamed");
    const proposal = await listed();
    expect(proposal.moving).toMatchObject({ from: "inbox/plan", to: "inbox/sub/renamed" });
    expect(await state()).toEqual(BEFORE);
    await accept(proposal);
    expect(await state()).toEqual({
      path: "inbox/sub/renamed",
      access: "trusted",
      about: "[[renamed]]",
      text: "See [[renamed|it]].",
    });
    expect(await queue()).toEqual([]);
    // No path is readable on the server, in either list.
    const held = JSON.stringify([server.resolved, server.calls.map((c) => c.body)]);
    expect(held).not.toMatch(/renamed|inbox/);

    await transport.proposals.undo(MOVE);
    expect(await state()).toMatchObject({ path: "inbox/plan", access: "trusted" });
    expect((await state()).text).toMatch(/\[\[(inbox\/)?plan\|it\]\]/);
    expect(await listed()).toMatchObject({
      status: "pending",
      moving: { to: "inbox/sub/renamed" },
    });
  });

  // What a bridge seals is only a claim: no part of it is trusted.
  it.each<[string, unknown, Record<string, unknown>?]>([
    ["its path climbs out of its folder", "inbox/../diary/a"],
    ["its path is no text", { a: 1 }],
    ["its path is too long", `inbox/${"a".repeat(600)}`],
    ["its path holds a control character", "inbox/a\u0007"],
    ["it was sealed for another note", "inbox/a", { target: "note_other" }],
  ])("cannot be read or accepted when %s", async (_why, to, sealed) => {
    await file(to, sealed);
    const proposal = await listed();
    expect(proposal.moving).toBeUndefined();
    expect(await transport.proposals.readBody(proposal)).toHaveProperty("decryptError");
    await expect(accept(proposal, "team/a")).rejects.toThrow(/could not be read/);
    expect(await state()).toEqual(BEFORE);
  });

  // A bridge disconnected since holds the older key, so with the server's help it
  // could have written what is proposed under it.
  it.each([
    { what: "filed under an older key", waited: false, broken: false, says: /older key/ },
    {
      what: "filed under an older key, its body broken",
      waited: false,
      broken: true,
      says: /older key/,
    },
    { what: "waiting when the key changed", waited: true, broken: false, says: /older key/ },
    {
      what: "under the current key, its body broken",
      waited: null,
      broken: true,
      says: /could not be read/,
    },
  ])("cannot be accepted when $what", async ({ waited, broken, says }) => {
    const { bridge_id: gone } = await approveBridge(server, transport, 0x72, "old-laptop");
    const older = server.sharedKeyVersion();
    if (waited) await file("work/a");
    if (waited !== null) await transport.bridges.revoke(gone);
    if (!waited) await file("work/a", {}, older);
    if (broken) (server.waiting[0] as Record<string, unknown>).body_ciphertext = "AQID";
    const proposal = await listed();
    expect((await transport.proposals.reviewMove(proposal)).refused).toMatch(says);
    await expect(accept(proposal)).rejects.toThrow(says);
    await expect(accept(proposal, "diary/plan")).rejects.toThrow(says);
    expect(await state()).toEqual(BEFORE);
  });

  it("follows the links after a batch that landed with no answer", async () => {
    await file("work/a");
    const proposal = await listed();
    const stop = intercept(async (method, path, _body, send) => {
      if (method !== "POST" || path !== "/notes/batch") return null;
      await send();
      return json(502, { code: "server_error", message: "bad gateway" });
    });
    await accept(proposal);
    stop();
    expect(await state()).toMatchObject({ path: "work/a", text: "See [[a|it]]." });
  });

  // Unlike a move of the person's own, which goes ahead without them.
  it("moves nothing when the links to the note cannot be read", async () => {
    await file("work/a");
    const proposal = await listed();
    transport.lock();
    transport = await unlockedHttpTransport();
    const stop = intercept(async (_method, path) =>
      path === "/notes/heads" ? json(500, { code: "server_error", message: "down" }) : null,
    );
    await expect(accept(proposal)).rejects.toThrow(/could not be read/);
    stop();
    expect(await state()).toEqual(BEFORE);
    expect(await queue()).toHaveLength(1);
  });

  it("moves a note to another level only once accepted, saying what that does", async () => {
    await file("work/plan-b");
    const proposal = await listed();
    expect(await state()).toEqual(BEFORE);
    expect(await transport.proposals.reviewMove(proposal)).toMatchObject({
      from: "inbox/plan",
      to: "work/plan-b",
      refused: null,
      before: "trusted",
      after: "shared",
      links: 2,
      linksComplete: true,
    });
    await accept(proposal);
    expect(await state()).toEqual({
      path: "work/plan-b",
      access: "shared",
      about: "[[plan-b]]",
      text: "See [[plan-b|it]].",
    });
    expect(await inHistory()).toMatchObject({ status: "accepted", auto_accepted: false });
    // Another device's accept of the same proposal, late, moves nothing.
    await expect(accept(proposal, "team/late")).rejects.toThrow(/already settled/);
    expect((await state()).path).toBe("work/plan-b");
  });

  // A link names the note it is to, whoever may read that note.
  it.each([
    ["to a private folder under a new name, with a link agents read", "diary/x", "work/ref", true],
    ["to a private folder under the name it has", "diary/plan", "work/ref", false],
    ["to a private folder, with links only in private notes", "diary/x", "diary/ref", false],
    ["to a folder agents read", "team/x", "work/ref", false],
  ])("says whether agents will see a new name they could not: %s", async (_why, to, path, seen) => {
    await transport.notes.createNote({ path, body: "[[inbox/plan]]" });
    await file("work/a");
    const { namedToAgents } = await transport.proposals.reviewMove(await listed(), to);
    expect(namedToAgents).toBe(seen);
  });

  // Only its path would reach it, which agents may not be told: the link stays as it
  // is, dead, and the person has to hear of it.
  it.each([
    ["an agent's move, a link in text", true, false],
    ["the person's move, a link in text", false, false],
    ["an agent's move, a link in frontmatter", true, true],
    ["the person's move, a link in frontmatter", false, true],
  ])("tells the person of a link left for naming a private folder: %s", async (_why, agent, fm) => {
    const link = "[[inbox/plan]]";
    const linker = await transport.notes.createNote({
      path: "inbox/linker",
      body: fm ? "" : link,
      frontmatter: fm ? { of: link } : {},
    });
    await transport.notes.createNote({ path: "inbox/beta", body: "" });
    let told = false;
    if (agent) {
      await file("work/plan");
      const proposal = await listed();
      expect((await transport.proposals.reviewMove(proposal)).linksComplete).toBe(true);
      expect((await transport.proposals.reviewMove(proposal, "diary/beta")).linksComplete).toBe(
        false,
      );
      const onLinksLeft = () => {
        told = true;
      };
      const item = { proposal, body: "moves", badge: "move", pairingLabel: "laptop" } as const;
      await transport.proposals.accept(item, { path: "diary/beta", onLinksLeft });
    } else {
      const moved = await transport.notes.updateMetadata(plan, { path: "diary/beta" });
      told = moved.linksLeft === true;
    }
    expect(told).toBe(true);
    const now = (await transport.notes.list()).find((n) => n.note_id === linker.note_id);
    const { body } = await transport.notes.readBody(linker.note_id, { fresh: true });
    expect(fm ? now?.frontmatter.of : body).toBe(link);
  });

  it("can be sent anywhere by the person, a private folder included", async () => {
    await file("work/a");
    const proposal = await listed();
    const review = await transport.proposals.reviewMove(proposal, "diary/plan");
    expect(review).toMatchObject({ refused: null, effect: "now-private", after: "private" });
    await accept(proposal, "diary/plan");
    expect(await state()).toMatchObject({ path: "diary/plan", access: "private" });
    expect(await inHistory()).toMatchObject({ moving: { from: "inbox/plan", to: "diary/plan" } });
  });

  it.each<[string, () => Promise<unknown>, RegExp]>([
    [
      "its folder became private",
      () => transport.folders.settings.set("work", "private"),
      /Agents can't use/,
    ],
    [
      "another note has the path",
      () => transport.notes.createNote({ body: "", path: "work/A" }),
      /already there/,
    ],
    [
      "a private note has the path",
      async () => {
        await transport.notes.createNote({ body: "", path: "work/a" });
        await transport.folders.settings.set("work/a", "private", "file");
      },
      /already there/,
    ],
  ])("cannot be accepted as proposed once %s, only sent elsewhere", async (_why, change, says) => {
    await change();
    await file("work/a");
    const proposal = await listed();
    expect((await transport.proposals.reviewMove(proposal)).refused).toMatch(says);
    await expect(accept(proposal)).rejects.toThrow(says);
    expect(await state()).toEqual(BEFORE);
    await accept(proposal, "team/a");
    expect((await state()).path).toBe("team/a");
  });

  // Where a note is, and what it is called, is this device's word. What the bridge
  // says it read is shown only as that.
  it.each([
    ["at a false path", "inbox/road14", "inbox/plan"],
    ["in a folder, and it has none now", "inbox/plan", null],
  ])("is shown where this device has the note when the bridge puts it %s", async (_why, from, now) => {
    if (now === null) await transport.notes.updateMetadata(plan, { path: null });
    await file("work/a", { from });
    const proposal = await listed();
    expect(proposal.moving).toEqual({ from: now, to: "work/a", name: "plan" });
    expect(proposal.path ?? null).toBe(now);
    expect(proposal.hints).toEqual([
      { kind: "stale_read", note_id: plan, note_path: from, now_at: now },
    ]);
    const [row] = server.waiting.splice(0);
    server.resolved.push({ ...row, status: "discarded" });
    expect((await inHistory())?.moving).toEqual({ from: now, to: "work/a", name: "plan" });
  });

  it("names no note, and cannot be accepted, when this device has none by that id", async () => {
    await file("work/a", { target: "note_other" });
    (server.waiting[0] as Record<string, unknown>).target_note_id = "note_other";
    const proposal = await listed();
    expect(proposal.moving).toEqual({ to: "work/a" });
    expect([proposal.path, proposal.hints]).toEqual([undefined, undefined]);
    expect((await transport.proposals.reviewMove(proposal)).refused).toMatch(/no longer/);
    await expect(accept(proposal)).rejects.toThrow();
  });

  it("says when the note moved since the agent read it, and still moves it", async () => {
    await file("work/a");
    await transport.notes.updateMetadata(plan, { path: "team/moved" });
    const proposal = await listed();
    expect(proposal.hints).toEqual([
      { kind: "stale_read", note_id: plan, note_path: "inbox/plan", now_at: "team/moved" },
    ]);
    await accept(proposal);
    expect((await state()).path).toBe("work/a");
    await transport.proposals.undo(MOVE);
    expect((await state()).path).toBe("team/moved");
  });

  it("cannot move a note in the trash", async () => {
    await file("work/a");
    await transport.notes.delete(plan);
    const proposal = await listed();
    expect((await transport.proposals.reviewMove(proposal)).refused).toMatch(/in the trash/);
    await expect(accept(proposal, "team/a")).rejects.toThrow(/in the trash/);
  });

  it.each<[string, () => Promise<unknown>, RegExp]>([
    [
      "another note took the old path",
      () => transport.notes.createNote({ body: "", path: "inbox/plan" }),
      /already there/,
    ],
    ["the note moved again", elsewhere("team/again"), /moved again/],
  ])("is not undone once %s", async (_why, change, says) => {
    await file("work/a");
    await accept(await listed());
    await change();
    const before = await state();
    await expect(transport.proposals.undo(MOVE)).rejects.toThrow(says);
    expect(await state()).toEqual(before);
    expect(await inHistory()).toMatchObject({ status: "accepted" });
  });

  // Names no new note may be given, but which this one had.
  it.each([
    ["C# tips", { path: "inbox/C# tips" }],
    ["old\u0085name", { path: "inbox/old\u0085name" }],
    ["Loose thoughts", { path: null, unfiled_name: "Loose thoughts" }],
  ])("gives the note back its old name, %s, when undone", async (_name, was) => {
    const row = server.notes.get(plan) as { meta: string; seal_key: number };
    const key = sharedKeyFor(await contentKey(server), row.seal_key);
    row.meta = encryptEnvelope(serialiseMeta({ ...EMPTY_META, ...was }), key, adForNoteMeta(plan));
    await transport.notes.list();
    await file("work/a", { from: was.path });
    await accept(await listed());
    expect((await state()).path).toBe("work/a");
    await transport.proposals.undo(MOVE);
    const back = (await transport.notes.list()).find((n) => n.note_id === plan);
    expect(back).toMatchObject(was);
  });

  it("says so when an undone move leaves the note private in a folder agents read", async () => {
    await file("work/a");
    await accept(await listed(), "diary/plan");
    expect(await transport.proposals.undo(MOVE)).toEqual({
      kind: "still-private",
      noteId: plan,
      path: "inbox/plan",
    });
    expect(await state()).toMatchObject({ path: "inbox/plan", access: "private" });
    // It was readable all along: nothing to say.
    await accept(await listed(), "work/b");
    expect(await transport.proposals.undo(MOVE)).toBeNull();
  });

  it("keeps typing not yet saved in the note it moves to another key", async () => {
    // Read while trusted and moved to private under the typing. The editor's next
    // save goes over the head the move sealed again, and lands.
    const open = await transport.notes.readBody(plan);
    await file("work/a");
    await accept(await listed(), "diary/plan");
    await transport.notes.patchBody(plan, {
      body: "typed meanwhile",
      previousSnapshotId: transport.notes.resealedHere(plan, open.snapshotId) ?? "none",
      opCount: open.opCount + 1,
    });
    const saved = await transport.notes.readBody(plan, { fresh: true });
    expect(saved.body).toBe("typed meanwhile");
  });
});
