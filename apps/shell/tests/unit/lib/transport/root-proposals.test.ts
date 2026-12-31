/**
 * Root proposals: whether an agent may propose a new note where no rule covers
 * its path. The setting is sealed beside the rules, in the person's copy and in
 * the copy bridges read, and every write of the rules carries it forward.
 *
 * And the browser's half of refusing proposals into private folders: a bridge
 * never sees a private folder outside the shared ones, so a new note proposed
 * into one queues, and this browser declines it before anyone sees it.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  adForProposal,
  adForProposalMeta,
  adForVaultDoc,
  decryptEnvelope,
  encryptEnvelope,
  sharedKeyFor,
} from "@/lib/crypto";
import { decodeRulesDoc, encodeRules, VaultDocError } from "@/lib/folders/vault-docs";
import { type DecryptedProposal, landingTaken } from "@/lib/proposals/proposal-data";
import { createMemoryKv } from "@/lib/transport/idb-kv";
import type { Transport } from "@/lib/transport/types";
import { type FakeServer, installFakeServer } from "./fake-server";
import { approveBridge, contentKey, TEST_KDF as KDF, unlockedHttpTransport } from "./harness";

const PAIRING = "pair_1";

describe("the rules document's root proposals", () => {
  it("reads a document without the field as allowing them", () => {
    const old = new TextEncoder().encode(JSON.stringify({ v: 1, rules: [] }));
    expect(decodeRulesDoc(old).settings.rootProposals).toBe("allow");
  });

  it("keeps block through a write and a read", () => {
    const rules = [{ folder_path: "work", kind: "folder", access: "shared" }] as const;
    const doc = decodeRulesDoc(encodeRules(rules, { rootProposals: "block" }));
    expect(doc.rules).toEqual(rules);
    expect(doc.settings.rootProposals).toBe("block");
  });

  it("refuses a value it does not know rather than read it as either", () => {
    const odd = new TextEncoder().encode(
      JSON.stringify({ v: 1, rules: [], root_proposals: "sometimes" }),
    );
    expect(() => decodeRulesDoc(odd)).toThrow(VaultDocError);
  });
});

describe("root proposals in the web transport", () => {
  let server: FakeServer;
  let transport: Transport;
  const record = new Map<string, string>();
  const open: Transport[] = [];

  /** A tab of this browser: every tab shares one device record. */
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

  /** A document as the server holds it, opened with `key`. */
  function opened(name: "access_rules" | "shared_rules", key: Uint8Array) {
    const doc = server.docs.get(name);
    if (!doc) throw new Error(`no ${name} document`);
    const plain = decryptEnvelope(doc.payload, key, adForVaultDoc(name, doc.version));
    return JSON.parse(new TextDecoder().decode(plain)) as {
      rules: Array<{ folder_path: string }>;
      root_proposals?: string;
    };
  }

  /** The person's copy and the bridges' copy, as the server holds them. */
  async function bothCopies() {
    const content = await contentKey(server);
    return {
      mine: opened("access_rules", content),
      bridges: opened("shared_rules", sharedKeyFor(content, server.sharedKeyVersion())),
    };
  }

  it("allows them until the person blocks them", async () => {
    expect(await transport.folders.settings.rootProposals()).toBe("allow");
  });

  it("seals block beside the rules, in the person's copy and the bridges' copy", async () => {
    await transport.folders.settings.set("work", "shared");
    await transport.folders.settings.setRootProposals("block");

    const { mine, bridges } = await bothCopies();
    expect(mine.root_proposals).toBe("block");
    expect(mine.rules.map((r) => r.folder_path)).toEqual(["work"]);
    expect(bridges.root_proposals).toBe("block");
    expect(bridges.rules.map((r) => r.folder_path)).toEqual(["work"]);
    expect(await transport.folders.settings.rootProposals()).toBe("block");

    await transport.folders.settings.setRootProposals("allow");
    expect((await bothCopies()).bridges.root_proposals).toBe("allow");
    expect(await transport.folders.settings.rootProposals()).toBe("allow");
  });

  it("a rule change carries it forward in both copies", async () => {
    await transport.folders.settings.setRootProposals("block");
    await transport.folders.settings.set("work", "shared");
    await transport.folders.settings.set("work/hr", "private");
    const { mine, bridges } = await bothCopies();
    expect(mine.root_proposals).toBe("block");
    expect(bridges.root_proposals).toBe("block");
  });

  it("a key rotation carries it forward into the bridges' copy under the new key", async () => {
    await transport.folders.settings.set("work", "shared");
    await transport.folders.settings.setRootProposals("block");
    const gone = await approveBridge(server, transport, 0x41, "breq_gone");
    await approveBridge(server, transport, 0x42, "breq_keep");
    await transport.bridges.revoke(gone.bridge_id);
    expect(server.sharedKeyVersion()).toBe(2);
    expect((await bothCopies()).bridges.root_proposals).toBe("block");
  });

  it("a tab that read the rules before the change does not drop it", async () => {
    const stale = await tab();
    await stale.folders.settings.list();
    await transport.folders.settings.setRootProposals("block");
    await stale.folders.settings.set("work", "shared");
    const { mine, bridges } = await bothCopies();
    expect(mine.rules.map((r) => r.folder_path)).toEqual(["work"]);
    expect(mine.root_proposals).toBe("block");
    expect(bridges.root_proposals).toBe("block");
  });

  it("Re-secure sharing writes back what this device last set, not a replayed copy", async () => {
    await transport.folders.settings.set("work", "shared");
    const keep = await approveBridge(server, transport, 0x43, "breq_keep");
    const docs = new Map([...server.docs].map(([k, v]) => [k, { ...v }]));
    await transport.folders.settings.setRootProposals("block");
    transport.lock();
    // The server restored from before the person chose Block.
    server.docs.clear();
    for (const [k, v] of docs) server.docs.set(k, v);

    const after = await tab();
    await after.notes.list();
    await after.bridges.resecure([keep.bridge_id]);
    const { mine, bridges } = await bothCopies();
    expect(mine.root_proposals).toBe("block");
    expect(bridges.root_proposals).toBe("block");
  });

  it("a bridges' copy that names a private note is written again without it, once", async () => {
    await transport.folders.settings.set("work", "trusted");
    await transport.folders.settings.set("work/x", "private", "file");
    const { mine, bridges } = await bothCopies();
    expect(mine.rules.map((r) => r.folder_path)).toEqual(["work", "work/x"]);
    expect(bridges.rules).toEqual([{ folder_path: "work", kind: "folder", access: "trusted" }]);
    const doc = server.docs.get("shared_rules");
    if (!doc) throw new Error("no rules for bridges");
    const key = sharedKeyFor(await contentKey(server), server.sharedKeyVersion());
    const ad = adForVaultDoc("shared_rules", doc.version);
    doc.payload = encryptEnvelope(new TextEncoder().encode(JSON.stringify(mine)), key, ad);
    transport.lock();

    const after = await tab();
    await after.notes.list();
    await vi.waitFor(async () => expect((await bothCopies()).bridges).toEqual(bridges));
    const { version } = server.docs.get("shared_rules") ?? {};
    await after.notes.list();
    await (await tab()).notes.list();
    await new Promise((r) => setTimeout(r, 50));
    expect(server.docs.get("shared_rules")?.version).toBe(version);
  });

  describe("a new note proposed into a private folder", () => {
    async function sharedKey(): Promise<Uint8Array> {
      return sharedKeyFor(await contentKey(server), server.sharedKeyVersion());
    }

    /** What a bridge files for review, sealed as it seals it. */
    async function file(
      id: string,
      path: string,
      target: string | null = null,
      createdAt = "2026-11-29T00:00:00Z",
    ) {
      const key = await sharedKey();
      const meta = { v: 1, path, frontmatter: {}, summary: null, target, base: null };
      server.waiting.push({
        proposal_id: id,
        target_note_id: target,
        base_snapshot_id: null,
        pairing_id: PAIRING,
        nonce: "",
        associated_data: "",
        status: "pending",
        created_at: createdAt,
        resolved_at: null,
        resolution_reason_ciphertext: null,
        seal_key: server.sharedKeyVersion(),
        body_ciphertext: encryptEnvelope(
          new TextEncoder().encode("agent text"),
          key,
          adForProposal(id, PAIRING),
        ),
        meta: encryptEnvelope(
          new TextEncoder().encode(JSON.stringify(meta)),
          key,
          adForProposalMeta(id),
        ),
      });
    }

    const rejects = (id: string) =>
      server.calls.filter((c) => c.method === "POST" && c.path === `/proposals/${id}/reject`)
        .length;

    beforeEach(async () => {
      await transport.folders.settings.set("work", "shared");
      await transport.folders.settings.set("work/hr", "private");
      await transport.folders.settings.set("diary", "private");
      await approveBridge(server, transport, 0x51, "breq_1");
    });

    it("is declined, and never listed for review, and the person is told", async () => {
      await file("prop_diary", "diary/today");
      await file("prop_hr", "work/hr/pay");
      await file("prop_root", "idea");
      await file("prop_work", "work/plan");
      const told: string[] = [];
      transport.proposals.onDeclined((declined) => told.push(...declined.map((d) => d.path)));

      const listed = (await transport.proposals.list("pending")).map((p) => p.proposal_id);
      expect(told.sort()).toEqual(["diary/today", "work/hr/pay"]);
      expect(listed.sort()).toEqual(["prop_root", "prop_work"]);
      expect(rejects("prop_diary")).toBe(1);
      expect(rejects("prop_hr")).toBe(1);
      expect(rejects("prop_root")).toBe(0);
      expect(server.waiting.map((p) => p.proposal_id).sort()).toEqual(["prop_root", "prop_work"]);
      expect(server.resolved.map((p) => p.status)).toEqual(["rejected", "rejected"]);
    });

    it("is declined once, however many lists run at once", async () => {
      await file("prop_diary", "diary/today");
      const other = await tab();
      const lists = await Promise.all([
        transport.proposals.list("pending"),
        transport.proposals.list("pending"),
        other.proposals.list("pending"),
      ]);
      for (const listed of lists) expect(listed).toEqual([]);
      expect(server.resolved.map((p) => p.proposal_id)).toEqual(["prop_diary"]);
      // Two tabs can each send one; the second is refused and still not listed.
      expect(rejects("prop_diary")).toBeLessThanOrEqual(2);
      expect(await other.proposals.list("pending")).toEqual([]);
    });

    it("is not declined from a replayed copy that still calls a shared folder private", async () => {
      const before = new Map([...server.docs].map(([k, v]) => [k, { ...v }]));
      await transport.folders.settings.set("diary", "shared");
      transport.lock();
      // The server restored the rules from before the person shared the folder.
      server.docs.clear();
      for (const [k, v] of before) server.docs.set(k, v);

      const after = await tab();
      await file("prop_diary", "diary/today");
      const listed = (await after.proposals.list("pending")).map((p) => p.proposal_id);
      expect(listed).toEqual(["prop_diary"]);
      expect(rejects("prop_diary")).toBe(0);
    });

    it("one waiting since before the rules changed is not declined: it is marked", async () => {
      // Filed before the server last stored the rules (the fake stamps them
      // 2026-10-10), so it may have come before the folder went private.
      await file("prop_diary", "diary/today", null, "2026-10-01T00:00:00Z");
      const listed = await transport.proposals.list("pending");
      expect(listed.map((p) => [p.proposal_id, p.private_now])).toEqual([["prop_diary", true]]);
      expect(rejects("prop_diary")).toBe(0);
    });

    it("at a path a private note has waits, and never lands there", async () => {
      const mine = await transport.notes.createNote({ body: "mine", path: "work/x" });
      await transport.folders.settings.set("work/x", "private", "file");
      await file("prop_same", "work/x");
      await file("prop_case", "work/X");
      await file("prop_free", "work/y");
      const listed = await transport.proposals.list("pending");
      const notes = await transport.notes.list();
      expect(listed.map((p) => [p.proposal_id, landingTaken(p, p.path, notes)])).toEqual([
        ["prop_same", "work/x"],
        ["prop_case", "work/X"],
        ["prop_free", null],
      ]);

      const item = { proposal: listed[0], body: "agent text" } as DecryptedProposal;
      await expect(transport.proposals.accept(item)).rejects.toThrow(/already there/);
      const made = await transport.proposals.accept(item, { path: "work/z" });
      const paths = new Map((await transport.notes.list()).map((n) => [n.note_id, n.path]));
      expect([paths.get(mine.note_id), paths.get(made)]).toEqual(["work/x", "work/z"]);
      expect((await transport.notes.readBody(mine.note_id, { fresh: true })).body).toBe("mine");
      expect(server.notes.get(mine.note_id)).toMatchObject({ access: "private", seal_key: 0 });
    });

    it("an edit to a note is not declined: only new notes are", async () => {
      const note = await transport.notes.createNote({ body: "x", path: "work/hr/old" });
      await file("prop_edit", "work/hr/old", note.note_id);
      const listed = (await transport.proposals.list("pending")).map((p) => p.proposal_id);
      expect(listed).toEqual(["prop_edit"]);
      expect(rejects("prop_edit")).toBe(0);
    });
  });
});
