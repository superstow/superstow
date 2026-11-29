/**
 * No two live notes share a path, compared ignoring case: a link to that path
 * could reach only one of them. Paths are sealed, so every check here runs in
 * the browser, in the web transport.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DecryptedProposal } from "@/components/reviewing/proposal-data";
import { createApiClient } from "@/lib/api/client";
import { ApiErrorResponse } from "@/lib/api/errors";
import type { KdfParams, Proposal } from "@/lib/api/types";
import { clientIdStore } from "@/lib/client-id";
import { adForProposal, deriveKek, encryptEnvelope, unwrapContentKey } from "@/lib/crypto";
import { createTestSessionStore } from "@/lib/session/store";
import { createHttpTransport } from "@/lib/transport/http";
import type { Transport } from "@/lib/transport/types";
import { type FakeServer, installFakeServer } from "./fake-server";

const KDF: KdfParams = {
  algorithm: "argon2id",
  v: 19,
  t: 2,
  m: 19456,
  p: 1,
  salt: "AAECAwQFBgcICQoLDA0ODw==",
};
const PASSPHRASE = "correct horse battery staple";
const ACCOUNT = "ACRN-TEST-0001";

describe("no two live notes at one path", () => {
  let server: FakeServer;
  let transport: Transport;

  beforeEach(async () => {
    server = installFakeServer(KDF);
    const api = createApiClient({ sessionStore: createTestSessionStore(), clientIdStore });
    transport = createHttpTransport({ api, draftBackend: {} as never });
    await transport.unlock({ passphrase: PASSPHRASE, accountId: ACCOUNT, kdfParams: KDF });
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

  describe("accepting an agent's new note", () => {
    async function contentKey(): Promise<Uint8Array> {
      const door = server.wraps[0];
      if (!door) throw new Error("the account has no door");
      const kek = await deriveKek(PASSPHRASE, door.kdf_params);
      return unwrapContentKey(door.wrapped_key, kek, ACCOUNT);
    }

    async function proposalAt(path: string): Promise<DecryptedProposal> {
      const key = await contentKey();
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
