/**
 * No two live notes share a path, compared ignoring case: a link to that path
 * could reach only one of them. Paths are sealed, so every check here runs in
 * the browser, in the web transport.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiErrorResponse } from "@/lib/api/errors";
import type { Proposal } from "@/lib/api/types";
import {
  adForNoteMeta,
  adForProposal,
  adForSnapshot,
  decryptEnvelope,
  encryptEnvelope,
  sharedKeyFor,
} from "@/lib/crypto";
import type { DecryptedProposal } from "@/lib/proposals/proposal-data";
import type { Transport } from "@/lib/transport/types";
import { type FakeServer, installFakeServer } from "./fake-server";
import {
  approveBridge,
  contentKey,
  intercept,
  TEST_KDF as KDF,
  unlockedHttpTransport,
} from "./harness";

describe("no two live notes at one path", () => {
  let server: FakeServer;
  let transport: Transport;

  beforeEach(async () => {
    server = installFakeServer(KDF);
    transport = await unlockedHttpTransport();
  });

  afterEach(() => {
    transport.lock();
    vi.restoreAllMocks();
  });

  const pathOf = async (noteId: string) =>
    (await transport.notes.list({ include_deleted: true })).find((n) => n.note_id === noteId)?.path;

  describe("a metadata save", () => {
    it("refuses a path another live note has, whatever its case", async () => {
      await transport.notes.createNote({ body: "a", path: "work/plan" });
      const b = await transport.notes.createNote({ body: "b", path: "work/other" });
      const err = await transport.notes
        .updateMetadata(b.note_id, { path: "work/Plan" })
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ApiErrorResponse);
      expect((err as ApiErrorResponse).status).toBe(409);
      expect((err as Error).message).toBe('A note named "Plan" is already there.');
      expect(await pathOf(b.note_id)).toBe("work/other");
    });

    it("lets a note change the case of its own name", async () => {
      const a = await transport.notes.createNote({ body: "a", path: "work/plan" });
      await transport.notes.updateMetadata(a.note_id, { path: "work/Plan" });
      expect(await pathOf(a.note_id)).toBe("work/Plan");
    });

    it("lets a note take the path of one in the trash, and unfile at any name", async () => {
      const gone = await transport.notes.createNote({ body: "a", path: "work/plan" });
      await transport.notes.delete(gone.note_id);
      const b = await transport.notes.createNote({ body: "b", path: "work/other" });
      await transport.notes.updateMetadata(b.note_id, { path: "work/plan" });
      expect(await pathOf(b.note_id)).toBe("work/plan");
      await transport.notes.updateMetadata(b.note_id, { path: null });
      expect(await pathOf(b.note_id)).toBeNull();
    });
  });

  describe("a restore from the trash", () => {
    it("takes the next free name when another note took its path meanwhile", async () => {
      const a = await transport.notes.createNote({ body: "a", path: "work/plan" });
      await transport.notes.delete(a.note_id);
      await transport.notes.createNote({ body: "b", path: "work/Plan" });
      const restored = await transport.notes.restore(a.note_id);
      expect(restored.path).toBe("work/plan 2");
      expect(await pathOf(a.note_id)).toBe("work/plan 2");
    });

    it("keeps its path when it is free", async () => {
      const a = await transport.notes.createNote({ body: "a", path: "work/plan" });
      await transport.notes.delete(a.note_id);
      expect((await transport.notes.restore(a.note_id)).path).toBe("work/plan");
    });

    it("to the top level takes the next free name there, in one write", async () => {
      const a = await transport.notes.createNote({ body: "a", path: "old/plan" });
      await transport.notes.delete(a.note_id);
      await transport.notes.createNote({ body: "b", path: "plan" });
      const before = server.calls.length;
      const restored = await transport.notes.restore(a.note_id, { unfile: true });
      expect(restored.path).toBe("plan 2");
      const writes = server.calls
        .slice(before)
        .filter((c) => c.method === "POST" && c.path === "/notes/batch");
      expect(writes).toHaveLength(1);
    });

    it("of a folder gives each note whose path was taken the next free name", async () => {
      const a = await transport.notes.createNote({ body: "a", path: "work/plan" });
      const b = await transport.notes.createNote({ body: "b", path: "work/notes" });
      await transport.folders.dirs.create("work");
      await transport.folders.dirs.delete("work");
      await transport.notes.createNote({ body: "c", path: "work/PLAN" });
      await transport.folders.dirs.restore("work");
      expect(await pathOf(a.note_id)).toBe("work/plan 2");
      expect(await pathOf(b.note_id)).toBe("work/notes");
    });

    it("of a folder never hands a note the free path another coming note has", async () => {
      const a = await transport.notes.createNote({ body: "a", path: "work/plan" });
      const b = await transport.notes.createNote({ body: "b", path: "work/plan 2" });
      await transport.folders.dirs.create("work");
      await transport.folders.dirs.delete("work");
      await transport.notes.createNote({ body: "c", path: "work/plan" });
      await transport.folders.dirs.restore("work");
      expect(await pathOf(a.note_id)).toBe("work/plan 3");
      expect(await pathOf(b.note_id)).toBe("work/plan 2");
    });
  });

  describe("repair on open", () => {
    it("renames every later note at a shared path, keeping the oldest there", async () => {
      // Two tabs or devices that each passed the check, before either saw the other.
      const first = await transport.notes.createNote({ body: "1", path: "work/plan" });
      const second = await transport.notes.createNote({ body: "2", path: "work/Plan" });
      const third = await transport.notes.createNote({ body: "3", path: "work/plan" });
      await transport.notes.createNote({ body: "x", path: "work/plan 2" });

      expect(await transport.notes.repairDuplicatePaths()).toBe(true);

      expect(await pathOf(first.note_id)).toBe("work/plan");
      expect(await pathOf(second.note_id)).toBe("work/Plan 3");
      expect(await pathOf(third.note_id)).toBe("work/plan 4");
      // Run again, as a second tab would: nothing left to do.
      expect(await transport.notes.repairDuplicatePaths()).toBe(false);
    });

    it("keeps a renamed note private where its shared path's own rule held it", async () => {
      await transport.folders.settings.set("work", "shared");
      const first = await transport.notes.createNote({ body: "1", path: "work/plan" });
      const later = await transport.notes.createNote({ body: "2", path: "work/plan" });
      await transport.folders.settings.set("work/plan", "private", "file");
      expect(server.notes.get(later.note_id)).toMatchObject({ access: "private", seal_key: 0 });

      await transport.notes.repairDuplicatePaths();

      expect(await pathOf(later.note_id)).toBe("work/plan 2");
      expect(server.notes.get(later.note_id)).toMatchObject({ access: "private", seal_key: 0 });
      expect(server.notes.get(first.note_id)).toMatchObject({ access: "private", seal_key: 0 });
    });

    it("gives a renamed note its shared path's own level, so it opens no wider", async () => {
      // A trusted folder, and a note level that keeps this name only shared.
      await transport.folders.settings.set("work", "trusted");
      const first = await transport.notes.createNote({ body: "1", path: "work/plan" });
      const later = await transport.notes.createNote({ body: "2", path: "work/plan" });
      await transport.folders.settings.set("work/plan", "shared", "file");
      expect(server.notes.get(later.note_id)).toMatchObject({ access: "shared" });

      await transport.notes.repairDuplicatePaths();

      expect(await pathOf(later.note_id)).toBe("work/plan 2");
      expect(server.notes.get(later.note_id)).toMatchObject({ access: "shared" });
      expect(server.notes.get(first.note_id)).toMatchObject({ access: "shared" });
      const rules = await transport.folders.settings.list();
      expect(rules).toContainEqual(
        expect.objectContaining({ folder_path: "work/plan 2", kind: "file", access: "shared" }),
      );
      expect(rules).toContainEqual(
        expect.objectContaining({ folder_path: "work/plan", kind: "file", access: "shared" }),
      );
    });

    it("never renames a note onto a folder with a level of its own", async () => {
      // The next free name is a folder with its own rule. A note there would
      // put a note rule and a folder rule on one key, or take the folder's level.
      for (const [parent, note, folder] of [
        ["shared", "private", "trusted"],
        ["trusted", "shared", "trusted"],
      ] as const) {
        const root = `w-${parent}-${note}`;
        await transport.folders.settings.set(root, parent);
        const first = await transport.notes.createNote({ body: "1", path: `${root}/plan` });
        const later = await transport.notes.createNote({ body: "2", path: `${root}/plan` });
        await transport.notes.createNote({ body: "x", path: `${root}/plan 2/inside` });
        await transport.folders.settings.set(`${root}/plan`, note, "file");
        await transport.folders.settings.set(`${root}/plan 2`, folder);

        await transport.notes.repairDuplicatePaths();

        expect(await pathOf(first.note_id)).toBe(`${root}/plan`);
        expect(await pathOf(later.note_id)).toBe(`${root}/plan 3`);
        expect(server.notes.get(later.note_id)).toMatchObject({ access: note });
        const rules = await transport.folders.settings.list();
        const atFolder = rules.filter((r) => r.folder_path === `${root}/plan 2`);
        expect(atFolder).toEqual([expect.objectContaining({ kind: "folder", access: folder })]);
      }
    });

    it("leaves notes in the trash and unfiled notes alone", async () => {
      const a = await transport.notes.createNote({ body: "a", path: "plan" });
      const b = await transport.notes.createNote({ body: "b", path: "plan" });
      await transport.notes.delete(b.note_id);
      expect(await transport.notes.repairDuplicatePaths()).toBe(false);
      expect(await pathOf(a.note_id)).toBe("plan");
      expect(await pathOf(b.note_id)).toBe("plan");
    });
  });

  // The one exception: an agent is not told the path was taken, so its note stays.
  describe("an agent's new note at the path of a private one", () => {
    const text = (s: string) => new TextEncoder().encode(s);
    const AGENTS = "note_agents";
    let mine: string;
    /** Every change sent for the private note that would let an agent read it. */
    let opened: unknown[];

    const row = (id: string) => {
      const found = server.notes.get(id);
      if (!found) throw new Error(`no note ${id}`);
      return found;
    };
    const listed = async (id: string, t = transport) =>
      (await t.notes.list({ include_deleted: true })).find((n) => n.note_id === id);

    /** A private note in a trusted folder, and a note a bridge files at `path`. */
    async function clash(path = "work/plan"): Promise<void> {
      await transport.folders.settings.set("work", "trusted");
      await transport.notes.createNote({ body: "other", path: "work/other" });
      mine = (await transport.notes.createNote({ body: "mine", path: "work/plan" })).note_id;
      await transport.folders.settings.set("work/plan", "private", "file");
      opened = [];
      intercept((_method, _path, body) => {
        JSON.stringify(body ?? null, (_, v) => {
          const about = v && typeof v === "object" && v.note_id === mine;
          if (about && ((v.seal_key ?? 0) > 0 || (v.access ?? "private") !== "private")) {
            opened.push(v);
          }
          return v;
        });
        return null;
      });
      const key = sharedKeyFor(await contentKey(server), 1);
      const meta = { v: 1, path, frontmatter: {}, structure: null };
      server.notes.set(AGENTS, {
        ...row(mine),
        note_id: AGENTS,
        meta: encryptEnvelope(text(JSON.stringify(meta)), key, adForNoteMeta(AGENTS)),
        meta_version: 1,
        access: "trusted",
        seal_key: 1,
        snapshot: {
          snapshot_id: "s_agents",
          payload: encryptEnvelope(text("agent text"), key, adForSnapshot(AGENTS, "s_agents")),
          op_count: 0,
          seal_key: 1,
        },
        origin: { pairing_id: "pair_bridge" },
        level_confirmed: false,
      });
      await transport.notes.list();
      await vi.waitFor(() => expect(row(AGENTS).level_confirmed).toBe(true));
    }

    /** The private note is as private as it was, and never was anything else. */
    async function stillPrivate(): Promise<void> {
      await transport.notes.list();
      await new Promise((r) => setTimeout(r, 20));
      const { access, seal_key, snapshot } = row(mine);
      expect({ access, seal_key }).toEqual({ access: "private", seal_key: 0 });
      const ad = adForSnapshot(mine, snapshot.snapshot_id);
      const body = decryptEnvelope(snapshot.payload, await contentKey(server), ad);
      expect(new TextDecoder().decode(body)).toBe("mine");
      expect(opened).toEqual([]);
    }

    it.each(["work/plan", "work/Plan"])("both stay as they are, at %s", async (path) => {
      await clash(path);
      const before = structuredClone(row(AGENTS));
      const later = await unlockedHttpTransport();
      for (const t of [transport, later]) {
        expect(await listed(AGENTS, t)).toMatchObject({ path, same_path: "agents" });
        expect((await listed(AGENTS, t))?.landed_outside_trusted).toBeUndefined();
        expect(await listed(mine, t)).toMatchObject({ path: "work/plan", same_path: "private" });
        expect(await t.notes.repairDuplicatePaths()).toBe(false);
        await t.folders.settings.set("elsewhere", "shared");
      }
      expect(row(AGENTS)).toEqual(before);
      await stillPrivate();
      later.lock();
    });

    it.each<{
      what: string;
      act: () => Promise<unknown>;
      /** The agent's note after it, where that is not trusted at its path. */
      agents?: { access?: string; path?: string };
    }>([
      {
        what: "the private note is renamed",
        act: () => transport.notes.updateMetadata(mine, { path: "work/diary" }),
      },
      {
        what: "the private note is moved to a folder agents can use",
        act: async () => {
          await transport.folders.settings.set("open", "trusted");
          await transport.notes.updateMetadata(mine, { path: "open/plan" });
        },
      },
      {
        what: "the private note is unfiled",
        act: () => transport.notes.updateMetadata(mine, { path: null }),
      },
      {
        what: "the private note's properties change",
        act: () => transport.notes.updateMetadata(mine, { frontmatter: { a: "b" } }),
      },
      { what: "the private note is trashed", act: () => transport.notes.delete(mine) },
      {
        what: "the private note is trashed and restored",
        act: async () => {
          await transport.notes.delete(mine);
          expect((await transport.notes.restore(mine)).path).toBe("work/plan 2");
        },
      },
      {
        what: "the agent's note is renamed",
        act: () => transport.notes.updateMetadata(AGENTS, { path: "work/plan 2" }),
        agents: { path: "work/plan 2" },
      },
      { what: "the agent's note is trashed", act: () => transport.notes.delete(AGENTS) },
      {
        what: "the agent's note is trashed and restored",
        act: async () => {
          await transport.notes.delete(AGENTS);
          await transport.notes.restore(AGENTS);
        },
        agents: { path: "work/plan 2" },
      },
      {
        what: "the folder is moved",
        act: () => transport.folders.dirs.move("work", "done"),
        agents: { path: "done/plan" },
      },
      {
        what: "the folder is trashed and restored",
        act: async () => {
          await transport.folders.dirs.create("work");
          await transport.folders.dirs.delete("work");
          await transport.folders.dirs.restore("work");
        },
        agents: { path: "work/plan 2" },
      },
      {
        what: "the folder becomes shared, and trusted again",
        act: async () => {
          await transport.folders.settings.set("work", "shared");
          expect(row(AGENTS)).toMatchObject({ access: "shared", seal_key: 1 });
          await transport.folders.settings.set("work", "trusted");
        },
      },
      {
        what: "the folder becomes private",
        act: () => transport.folders.settings.set("work", "private"),
        agents: { access: "private" },
      },
      {
        what: "a level is chosen for the shared name",
        act: async () => {
          for (const level of ["shared", "trusted", null] as const) {
            await expect(
              transport.folders.settings.set("work/plan", level, "file"),
            ).rejects.toThrow(/Rename one of them first/);
          }
        },
      },
      ...[
        { body: "opens", access: "private" },
        // It cannot be sealed again, so it stays as it was.
        { body: "does not open", access: "trusted" },
      ].map(({ body, access }) => ({
        what: `a level is chosen after its folder was private, and the agent's text ${body}`,
        act: async () => {
          if (body === "does not open") row(AGENTS).snapshot.payload = row(mine).snapshot.payload;
          await transport.folders.settings.set("work", "private");
          await transport.notes.list();
          await transport.folders.settings.set("work", "trusted");
          for (const level of ["shared", "trusted", null] as const) {
            await expect(
              transport.folders.settings.set("work/plan", level, "file"),
            ).rejects.toThrow(/Rename one of them first/);
          }
        },
        agents: { access },
      })),
      {
        what: "it is trashed while a key change is owed, and restored after it",
        act: async () => {
          const bridge = await approveBridge(server, transport, 0x41, "breq_a");
          const undo = intercept((method) =>
            method === "DELETE" ? new Response("{}", { status: 500 }) : null,
          );
          await transport.bridges.revoke(bridge.bridge_id).catch(() => undefined);
          undo();
          await transport.notes.delete(mine);
          await transport.notes.list();
          await transport.bridges.revoke(bridge.bridge_id);
          await transport.notes.list();
          const ownRules = async () =>
            (await transport.folders.settings.list())
              .filter((r) => r.kind === "file")
              .map((r) => `${r.folder_path}:${r.access}`);
          expect(await ownRules()).toEqual(["work/plan:private"]);
          expect(row(AGENTS)).toMatchObject({ access: "trusted", seal_key: 2 });
          expect((await transport.notes.restore(mine)).path).toBe("work/plan 2");
          expect(await ownRules()).toEqual(["work/plan 2:private"]);
        },
      },
      {
        what: "a listing says it is in the trash, and its folder is shared later",
        act: async () => {
          const undo = intercept(async (method, path, _body, send) => {
            if (method !== "GET" || path !== "/account/notes") return null;
            const rows = (await (await send()).json()) as Array<{
              note_id: string;
              updated_at: string;
            }>;
            return Response.json(
              rows.map((r) => (r.note_id === mine ? { ...r, deleted_at: r.updated_at } : r)),
            );
          });
          await transport.notes.list();
          await new Promise((r) => setTimeout(r, 20));
          undo();
          await transport.folders.settings.set("work", "shared");
        },
        agents: { access: "shared" },
      },
      {
        what: "the shared key moves",
        act: async () => {
          const bridge = await approveBridge(server, transport, 0x41, "breq_a");
          await transport.bridges.revoke(bridge.bridge_id);
          expect(row(AGENTS).seal_key).toBe(2);
        },
      },
    ])("the private note stays private when $what", async ({ act, agents = {} }) => {
      await clash();
      await act();
      await stillPrivate();
      if (row(AGENTS).deleted_at !== null) return;
      const { access = "trusted", path = "work/plan" } = agents;
      expect({ access: row(AGENTS).access, path: (await listed(AGENTS))?.path }).toEqual({
        access,
        path,
      });
      expect((row(AGENTS).seal_key ?? 0) > 0).toBe(access !== "private");
    });
  });

  describe("accepting an agent's new note", () => {
    async function proposalAt(path: string): Promise<DecryptedProposal> {
      const key = await contentKey(server);
      const p = {
        proposal_id: "prop_1",
        target_note_id: null,
        pairing_id: "pair_1",
        nonce: "",
        associated_data: "",
        status: "pending",
        created_at: "2026-11-28T00:00:00Z",
        resolved_at: null,
        resolution_reason_ciphertext: null,
        path,
        body_ciphertext: encryptEnvelope(
          new TextEncoder().encode("agent text"),
          key,
          adForProposal("prop_1", "pair_1"),
        ),
      } as unknown as Proposal;
      return { proposal: p, body: "agent text" } as unknown as DecryptedProposal;
    }

    const creates = () => server.calls.filter((c) => c.method === "POST" && c.path === "/notes");

    it("refuses a path another live note has, whatever its case, and makes nothing", async () => {
      await transport.notes.createNote({ body: "a", path: "inbox/idea" });
      const before = creates().length;
      await expect(transport.proposals.accept(await proposalAt("inbox/Idea"))).rejects.toThrow(
        'A note named "Idea" is already there.',
      );
      expect(creates()).toHaveLength(before);
      expect(server.calls.some((c) => c.path === "/proposals/prop_1/accept")).toBe(false);
    });

    it("refuses a name a link could not reach, with the reason a rename gives", async () => {
      await expect(transport.proposals.accept(await proposalAt("inbox/a#b"))).rejects.toThrow(
        "A name can't contain [ ] # | or ^. They're used for links between notes.",
      );
    });

    it("checks the path the reviewer moved it to", async () => {
      await transport.notes.createNote({ body: "a", path: "elsewhere/idea" });
      await expect(
        transport.proposals.accept(await proposalAt("inbox/idea"), { path: "elsewhere/idea" }),
      ).rejects.toThrow('A note named "idea" is already there.');
    });
  });
});
