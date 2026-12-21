/**
 * The default level for new notes: sealed beside the rules like root proposals,
 * and stamped by this browser as a visible rule on what it makes where no rule
 * covers the place. Shared is free; a Trusted default needs paid time, and
 * without it what is made starts private.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Proposal } from "@/lib/api/types";
import {
  adForProposal,
  adForVaultDoc,
  decryptEnvelope,
  encryptEnvelope,
  sharedKeyFor,
} from "@/lib/crypto";
import { decodeRulesDoc, encodeRules, VaultDocError } from "@/lib/folders/vault-docs";
import type { DecryptedProposal } from "@/lib/proposals/proposal-data";
import { createMemoryKv } from "@/lib/transport/idb-kv";
import type { Transport } from "@/lib/transport/types";
import { type FakeServer, installFakeServer } from "./fake-server";
import { contentKey, TEST_KDF as KDF, TEST_SECRET, unlockedHttpTransport } from "./harness";

describe("the rules document's default level", () => {
  it("reads a document without the field as private", () => {
    const old = new TextEncoder().encode(JSON.stringify({ v: 1, rules: [] }));
    expect(decodeRulesDoc(old).settings.defaultAccess).toBe("private");
  });

  it("keeps a level through a write and a read, beside root proposals", () => {
    const doc = decodeRulesDoc(
      encodeRules([], { rootProposals: "block", defaultAccess: "trusted" }),
    );
    expect(doc.settings).toEqual({ rootProposals: "block", defaultAccess: "trusted" });
  });

  it("refuses a level it does not know rather than read it as any", () => {
    const odd = new TextEncoder().encode(
      JSON.stringify({ v: 1, rules: [], default_access: "public" }),
    );
    expect(() => decodeRulesDoc(odd)).toThrow(VaultDocError);
  });
});

describe("the default level in the web transport", () => {
  let server: FakeServer;
  let transport: Transport;
  const record = new Map<string, string>();
  const open: Transport[] = [];

  async function tab(): Promise<Transport> {
    const t = await unlockedHttpTransport({ deviceBackend: createMemoryKv(record) });
    open.push(t);
    return t;
  }

  beforeEach(async () => {
    record.clear();
    server = installFakeServer(KDF);
    transport = await tab();
  });

  afterEach(() => {
    for (const t of open.splice(0)) t.lock();
    vi.restoreAllMocks();
  });

  function opened(name: "access_rules" | "shared_rules", key: Uint8Array) {
    const doc = server.docs.get(name);
    if (!doc) throw new Error(`no ${name} document`);
    const plain = decryptEnvelope(doc.payload, key, adForVaultDoc(name, doc.version));
    return JSON.parse(new TextDecoder().decode(plain)) as {
      rules: Array<{ folder_path: string }>;
      root_proposals?: string;
      default_access?: string;
    };
  }

  async function bothCopies() {
    const content = await contentKey(server);
    return {
      mine: opened("access_rules", content),
      bridges: opened("shared_rules", sharedKeyFor(content, server.sharedKeyVersion())),
    };
  }

  const rules = async () =>
    (await transport.folders.settings.list()).map((r) => [r.folder_path, r.kind, r.access]);
  const billingReads = () => server.calls.filter((c) => c.path === "/billing").length;
  /** The level the server holds the note at, and whether it is under a shared key. */
  const held = (noteId: string) => {
    const n = server.notes.get(noteId);
    return { access: n?.access, shared: (n?.seal_key ?? 0) > 0 };
  };

  it("is private until the person changes it", async () => {
    expect(await transport.folders.settings.defaultAccess()).toBe("private");
  });

  it("seals the level beside the rules in both copies, and keeps root proposals", async () => {
    await transport.folders.settings.setRootProposals("block");
    await transport.folders.settings.setDefaultAccess("shared");
    const { mine, bridges } = await bothCopies();
    expect(mine.default_access).toBe("shared");
    expect(bridges.default_access).toBe("shared");
    expect(mine.root_proposals).toBe("block");
    expect(await transport.folders.settings.defaultAccess()).toBe("shared");

    await transport.folders.settings.setRootProposals("allow");
    await transport.folders.settings.set("work", "shared");
    expect((await bothCopies()).mine.default_access).toBe("shared");
  });

  describe("stamping", () => {
    beforeEach(async () => {
      await transport.folders.settings.set("work", "shared");
      await transport.folders.settings.set("diary", "private");
      await transport.folders.settings.setDefaultAccess("shared");
    });

    it("gives a new top-level note a visible rule at the default, sealed shared", async () => {
      const note = await transport.notes.createNote({
        body: "x",
        path: "idea",
        stampDefault: true,
      });
      expect(await rules()).toContainEqual(["idea", "file", "shared"]);
      expect(held(note.note_id)).toEqual({ access: "shared", shared: true });
    });

    it("stamps nothing for a create that does not ask, or a note with no place", async () => {
      await transport.notes.createNote({ body: "x", path: "copy" });
      await transport.notes.createNote({ body: "x", stampDefault: true });
      expect(await rules()).toEqual([
        ["work", "folder", "shared"],
        ["diary", "folder", "private"],
      ]);
    });

    it("gives a note made with no folder a top-level name, so the default reaches it", async () => {
      const first = await transport.notes.createNote({
        body: "",
        stampDefault: true,
        topLevelName: "untitled",
      });
      const second = await transport.notes.createNote({
        body: "",
        stampDefault: true,
        topLevelName: "untitled",
      });
      expect(first.path).toBe("untitled");
      expect(second.path).toBe("untitled 2");
      const all = await rules();
      expect(all).toContainEqual(["untitled", "file", "shared"]);
      expect(all).toContainEqual(["untitled 2", "file", "shared"]);
      expect(held(first.note_id)).toEqual({ access: "shared", shared: true });
    });

    it("leaves a note made with no folder unfiled when the default would not share it", async () => {
      await transport.folders.settings.setDefaultAccess("trusted");
      server.setPlan("free");
      const lapsed = await transport.notes.createNote({
        body: "",
        stampDefault: true,
        topLevelName: "untitled",
      });
      expect(lapsed.path).toBeNull();
      await transport.folders.settings.setDefaultAccess("private");
      const other = await tab();
      server.setPlan("paid");
      const plain = await other.notes.createNote({
        body: "",
        stampDefault: true,
        topLevelName: "untitled",
      });
      expect(plain.path).toBeNull();
      expect(await rules()).toHaveLength(2);
    });

    it("stamps nothing inside a covered folder, and a private folder keeps its note", async () => {
      await transport.notes.createNote({ body: "x", path: "work/plan", stampDefault: true });
      const secret = await transport.notes.createNote({
        body: "x",
        path: "diary/today",
        stampDefault: true,
      });
      expect(await rules()).toHaveLength(2);
      expect(held(secret.note_id)).toEqual({ access: "private", shared: false });
    });

    it("stamps the new folder a note brings, so the next note there inherits", async () => {
      await transport.notes.createNote({ body: "x", path: "proj/a/b", stampDefault: true });
      await transport.notes.createNote({ body: "y", path: "proj/c", stampDefault: true });
      const all = await rules();
      expect(all).toContainEqual(["proj", "folder", "shared"]);
      expect(all).toHaveLength(3);
    });

    it("stamps a note in a folder that is already there, never the folder", async () => {
      await transport.notes.createNote({ body: "x", path: "old/kept" });
      await transport.notes.createNote({ body: "y", path: "old/new", stampDefault: true });
      const all = await rules();
      expect(all).toContainEqual(["old/new", "file", "shared"]);
      expect(all.some(([path]) => path === "old")).toBe(false);
    });

    it.each([
      { level: "shared", plan: "free", stamps: "shared" },
      { level: "shared", plan: null, stamps: "shared" },
      { level: "trusted", plan: "free", stamps: "private" },
      { level: "trusted", plan: null, stamps: "private" },
    ] as const)("a $level default with the plan $plan stamps $stamps", async ({
      level,
      plan,
      stamps,
    }) => {
      await transport.folders.settings.setDefaultAccess(level);
      server.setPlan(plan);
      // A page of its own, so no plan read earlier is reused.
      const page = await tab();
      const note = await page.notes.createNote({ body: "x", path: "a", stampDefault: true });
      expect(held(note.note_id).access).toBe(stamps);
      if (stamps === "private") expect(await rules()).toHaveLength(2);
      else expect(await rules()).toContainEqual(["a", "file", stamps]);
    });

    // An unlock starts a new session, over an open one too: the plan it read is
    // not reused, so time that lapsed meanwhile stamps nothing.
    it.each([
      [
        "after a lock",
        (t: Transport) => {
          t.lock();
          return t.unlock(TEST_SECRET);
        },
      ],
      ["over the open session", (t: Transport) => t.unlock(TEST_SECRET)],
    ])("reads the plan again on an unlock %s", async (_when, unlockAgain) => {
      await transport.folders.settings.setDefaultAccess("trusted");
      await transport.notes.createNote({ body: "x", path: "a", stampDefault: true });
      server.setPlan("free");
      await unlockAgain(transport);
      const lapsed = await transport.notes.createNote({ body: "y", path: "b", stampDefault: true });
      expect(held(lapsed.note_id)).toEqual({ access: "private", shared: false });
      expect(await rules()).not.toContainEqual(["b", "file", "trusted"]);
    });

    it("stamps on a server without plans", async () => {
      server.setPlan("no plans");
      await transport.notes.createNote({ body: "x", path: "idea", stampDefault: true });
      expect(await rules()).toContainEqual(["idea", "file", "shared"]);
    });

    it("stamps a new folder made by hand, and nothing for a folder made otherwise", async () => {
      await transport.folders.dirs.create("plans", { stampDefault: true });
      await transport.folders.dirs.create("moved-here");
      const all = await rules();
      expect(all).toContainEqual(["plans", "folder", "shared"]);
      expect(all.some(([path]) => path === "moved-here")).toBe(false);
    });

    it("stamps a new note an accepted proposal makes", async () => {
      const key = await contentKey(server);
      const p = {
        proposal_id: "prop_1",
        target_note_id: null,
        pairing_id: "pair_1",
        nonce: "",
        associated_data: "",
        status: "pending",
        created_at: "2026-11-29T00:00:00Z",
        resolved_at: null,
        resolution_reason_ciphertext: null,
        path: "from-agent",
        body_ciphertext: encryptEnvelope(
          new TextEncoder().encode("agent text"),
          key,
          adForProposal("prop_1", "pair_1"),
        ),
      } as unknown as Proposal;
      const noteId = await transport.proposals.accept({
        proposal: p,
        body: "agent text",
      } as unknown as DecryptedProposal);
      expect(await rules()).toContainEqual(["from-agent", "file", "shared"]);
      expect(held(noteId)).toEqual({ access: "shared", shared: true });
    });

    it("stamps only the note an accepted proposal makes, never the folder it brings", async () => {
      const key = await contentKey(server);
      const p = {
        proposal_id: "prop_2",
        target_note_id: null,
        pairing_id: "pair_1",
        nonce: "",
        associated_data: "",
        status: "pending",
        created_at: "2026-11-29T00:00:00Z",
        resolved_at: null,
        resolution_reason_ciphertext: null,
        path: "agent-dir/idea",
        body_ciphertext: encryptEnvelope(
          new TextEncoder().encode("agent text"),
          key,
          adForProposal("prop_2", "pair_1"),
        ),
      } as unknown as Proposal;
      const noteId = await transport.proposals.accept({
        proposal: p,
        body: "agent text",
      } as unknown as DecryptedProposal);
      const all = await rules();
      expect(all).toContainEqual(["agent-dir/idea", "file", "shared"]);
      expect(all.some(([path]) => path === "agent-dir")).toBe(false);
      expect(held(noteId)).toEqual({ access: "shared", shared: true });
    });

    it("a stamped note's rule follows it when it is renamed", async () => {
      const made = await transport.notes.createNote({
        body: "",
        path: "named",
        stampDefault: true,
      });
      await transport.notes.updateMetadata(made.note_id, { path: "renamed" });
      const all = await rules();
      expect(all).toContainEqual(["renamed", "file", "shared"]);
      expect(all).toHaveLength(3);
    });

    it("previews what an import would share", async () => {
      await transport.notes.createNote({ body: "x", path: "old/kept" });
      const preview = await transport.folders.settings.previewDefaultLevel([
        "idea",
        "proj/a",
        "proj/sub/b",
        "work/x",
        "diary/y",
        "old/z",
      ]);
      expect(preview).toEqual({
        level: "shared",
        notes: 4,
        folders: 2,
        underRules: { shared: 1, trusted: 0 },
      });
      await transport.folders.settings.setDefaultAccess("trusted");
      server.setPlan("free");
      const other = await tab();
      expect(await other.folders.settings.previewDefaultLevel(["idea"])).toEqual({
        level: "private",
        notes: 0,
        folders: 0,
        underRules: { shared: 0, trusted: 0 },
      });
    });
  });

  it("reads no plan while the default is private", async () => {
    await transport.notes.createNote({ body: "x", path: "idea", stampDefault: true });
    expect(await rules()).toEqual([]);
    expect(billingReads()).toBe(0);
  });
});
