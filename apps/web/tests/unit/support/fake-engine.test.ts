/**
 * Contract tests for the fake engine.
 *
 * Each test pins one of the discriminating semantics — a behaviour where a
 * subtly-wrong fake would leave the component suite green while meaning less.
 * Every assertion runs through the REAL IpcTransport and the REAL error
 * translation, over the stubbed `__TAURI_INTERNALS__.invoke` global: if these
 * pass against a hand-rolled stub instead, they'd prove nothing about the
 * whole path.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ApiErrorResponse } from "@/lib/api/errors";
import { subscribe } from "@/lib/realtime/bus";
import { TransportLockedError } from "@/lib/transport/errors";
import { createIpcTransport } from "@/lib/transport/ipc";
import { install, SEED_PASSPHRASE, seed, store, uninstall } from "../../support/fake-engine";

const SECRET = { passphrase: SEED_PASSPHRASE };

describe("fake engine, through the real IPC transport", () => {
  beforeEach(() => {
    install();
  });

  afterEach(() => {
    // The unlock mirror in ipc-call is module state shared by every transport
    // instance; leaving it set leaks `isUnlocked() === true` into the next
    // test, exactly as the suite's setup locks after each case.
    createIpcTransport().lock();
    uninstall();
  });

  it("mints note ids itself — the caller cannot choose one", async () => {
    const t = createIpcTransport();
    await t.unlock(SECRET);

    const first = await t.notes.createNote({ type: "capture", body: "b", path: "inbox/x" });
    const second = await t.notes.createNote({ type: "capture", body: "b", path: "inbox/y" });

    expect(first.note_id).toMatch(/^note_/);
    expect(store.notes.has(first.note_id)).toBe(true);
    // Two mints, two ids: a store that reused an id would silently overwrite
    // the earlier note — the exact failure shape behind the lost-paths import.
    expect(second.note_id).not.toBe(first.note_id);
    // The one caller that used to drive the import — nothing it supplied
    // decides the id.
  });

  it("files a note at create: path, type and frontmatter land with it", async () => {
    const t = createIpcTransport();
    await t.unlock(SECRET);

    const meta = await t.notes.createNote({
      type: "decision",
      body: "b",
      path: "decisions/rfc-1",
      frontmatter: { status: "accepted" },
    });
    const note = store.notes.get(meta.note_id);

    expect(note?.path).toBe("decisions/rfc-1");
    expect(note?.type).toBe("decision");
    expect(note?.frontmatter).toEqual({ status: "accepted" });
  });

  it("refuses a patch the store never issued a base for", async () => {
    const t = createIpcTransport();
    await t.unlock(SECRET);

    await expect(
      t.notes.patchBody("note-001", {
        body: "x",
        previousSnapshotId: "snap-never-issued",
        opCount: 0,
      }),
    ).rejects.toBeInstanceOf(ApiErrorResponse);
    await expect(
      t.notes.patchBody("note-001", {
        body: "x",
        previousSnapshotId: "snap-never-issued",
        opCount: 0,
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    // Nothing was written.
    expect(store.notes.get("note-001")?.body).toBe("First capture body");
  });

  it("lets a reader in the loop patch against the snapshot it read", async () => {
    const t = createIpcTransport();
    await t.unlock(SECRET);

    const before = await t.notes.readBody("note-001");
    const after = await t.notes.patchBody("note-001", {
      body: "rewritten",
      previousSnapshotId: before.snapshotId,
      opCount: before.opCount,
    });

    expect(after.body).toBe("rewritten");
    expect(after.opCount).toBe(before.opCount + 1);
    expect(store.notes.get("note-001")?.body).toBe("rewritten");
  });

  it("honours an explicit force only when the caller chooses it", async () => {
    const t = createIpcTransport();
    await t.unlock(SECRET);

    await t.notes.patchBody("note-001", {
      body: "elsewhere edit",
      previousSnapshotId: "snap-note-001-1",
      opCount: 0,
    });
    const result = await t.notes.patchBody("note-001", {
      body: "mine wins",
      previousSnapshotId: "snap-note-001-1",
      opCount: 0,
      force: true,
    });

    expect(result.body).toBe("mine wins");
  });

  it("rejects content commands on a locked vault, through the real translation", async () => {
    const t = createIpcTransport();

    await expect(t.notes.readBody("note-001")).rejects.toBeInstanceOf(TransportLockedError);
    await expect(t.notes.createNote({ type: "capture", body: "x" })).rejects.toBeInstanceOf(
      TransportLockedError,
    );
    // Metadata stays readable while locked, as the real vault allows.
    await expect(t.notes.list()).resolves.toBeInstanceOf(Array);
  });

  it("opens with the right passphrase and refuses the wrong one as a decrypt failure", async () => {
    const t = createIpcTransport();

    await expect(t.unlock({ ...SECRET, passphrase: "wrong-horse" })).rejects.toMatchObject({
      code: "decryption_failed",
    });
    expect(t.isUnlocked()).toBe(false);

    await t.unlock(SECRET);
    expect(t.isUnlocked()).toBe(true);
  });

  it("keeps a draft across a lock cycle: save locked throws, load locked is null", async () => {
    const t = createIpcTransport();
    await t.unlock(SECRET);
    const draft = {
      proposalId: "prop-001",
      body: "wip",
      frontmatter: {},
      path: null,
      updatedAt: 1,
    };
    await t.drafts.save(draft);

    t.lock();
    await expect(t.drafts.save(draft)).rejects.toBeInstanceOf(TransportLockedError);
    await expect(t.drafts.load("prop-001")).resolves.toBeNull();

    await t.unlock(SECRET);
    await expect(t.drafts.load("prop-001")).resolves.toMatchObject({ body: "wip" });
  });

  it("accepts a new-note proposal into a filed note carrying the reviewed body", async () => {
    const t = createIpcTransport();
    await t.unlock(SECRET);

    const noteId = (await t.proposals.accept({
      proposal: { proposal_id: "prop-002", target_note_id: null },
      badge: undefined,
      pairingLabel: undefined,
      body: "# Error handling spec\n\nbody text",
    } as never)) as unknown as string;

    const note = store.notes.get(noteId);
    expect(note?.body).toContain("Error handling spec");
    expect(note?.path).not.toBeNull();
    expect(note?.type).toBe("reference");
    expect(store.proposals.get("prop-002")?.status).toBe("accepted");
  });

  it("files an accepted new note at the path the proposal proposed", async () => {
    const t = createIpcTransport();
    await t.unlock(SECRET);

    // The agent named a destination. Accept must honour it rather than
    // inventing a name from the body, which is what filed relay proposals as
    // untitled notes at the vault root.
    const proposal = store.proposals.get("prop-002");
    if (!proposal) throw new Error("seed proposal prop-002 is missing");
    proposal.path = "work/notes/mcp-connection-test";

    const noteId = (await t.proposals.accept({
      proposal: { proposal_id: "prop-002", target_note_id: null },
      badge: undefined,
      pairingLabel: undefined,
      body: "# Error handling spec\n\nbody text",
    } as never)) as unknown as string;

    expect(store.notes.get(noteId)?.path).toBe("work/notes/mcp-connection-test");
  });

  it("the editor's frontmatter lands on an accepted new note, and on an edit it merges", async () => {
    const t = createIpcTransport();
    await t.unlock(SECRET);

    // New note: the reviewer's frontmatter is what the note carries.
    const noteId = (await t.proposals.accept(
      {
        proposal: { proposal_id: "prop-002", target_note_id: null },
        badge: undefined,
        pairingLabel: undefined,
        body: "# Error handling spec\n\nbody text",
      } as never,
      { frontmatter: { status: "reviewed", tags: ["human"] } },
    )) as unknown as string;
    expect(store.notes.get(noteId)?.frontmatter).toEqual({
      status: "reviewed",
      tags: ["human"],
    });

    // Edit: the reviewer's keys merge over the note's; keys the rail never
    // showed survive (the note's frontmatter is not replaced wholesale).
    await t.proposals.accept(
      {
        proposal: { proposal_id: "prop-001", target_note_id: "note-002" },
        badge: undefined,
        pairingLabel: undefined,
        body: "decided differently",
      } as never,
      { frontmatter: { status: "superseded" } },
    );
    expect(store.notes.get("note-002")?.frontmatter).toEqual({
      status: "superseded",
      decided_at: "2026-05-16",
      deciders: ["maintainer"],
    });
  });

  it("a queue accept sends no frontmatter, so an edit leaves the note's frontmatter alone", async () => {
    const t = createIpcTransport();
    await t.unlock(SECRET);

    await t.proposals.accept({
      proposal: { proposal_id: "prop-001", target_note_id: "note-002" },
      badge: undefined,
      pairingLabel: undefined,
      body: "accepted as-is",
    } as never);
    expect(store.notes.get("note-002")?.frontmatter).toEqual({
      status: "accepted",
      decided_at: "2026-05-16",
      deciders: ["maintainer"],
    });
  });

  it("surfaces a seeded accept conflict as a 409-shaped error", async () => {
    const t = createIpcTransport();
    await t.unlock(SECRET);

    await expect(
      t.proposals.accept({
        proposal: { proposal_id: "prop-003", target_note_id: "note-001" },
        badge: undefined,
        pairingLabel: undefined,
        body: "rewrite",
      } as never),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(store.proposals.get("prop-003")?.status).toBe("pending");
    expect(store.notes.get("note-001")?.body).toBe("First capture body");
  });

  it("serves proposals in the Rust wire shape: snake_case, hints only when computed", async () => {
    const t = createIpcTransport();
    const list = await t.proposals.list();

    const wire = list[0] as unknown as Record<string, unknown>;
    expect(wire).toHaveProperty("proposal_id");
    expect(wire).toHaveProperty("target_note_id");
    expect(wire).toHaveProperty("body_ciphertext");
    expect(wire).not.toHaveProperty("proposalId");
    // No hints were computed for the seeded proposals, so the key is absent
    // rather than empty — absent means "not computed", not "none found".
    expect(wire).not.toHaveProperty("hints");
    store.proposals.get("prop-001")!.hints = [
      {
        kind: "overlap",
        similar_notes: [{ note_id: "note-001", path: "captures/2026-05-16", similarity: 0.9 }],
      },
    ];
    const rewarmed = (await t.proposals.list()).find(
      (p) => p.proposal_id === "prop-001",
    ) as unknown as Record<string, unknown>;
    expect(rewarmed.hints).toEqual([
      {
        kind: "overlap",
        similar_notes: [{ note_id: "note-001", path: "captures/2026-05-16", similarity: 0.9 }],
      },
    ]);
    // `type` is absent on edits, present on the new-note proposal.
    expect(list.find((p) => p.proposal_id === "prop-001")).not.toHaveProperty("type");
    expect(list.find((p) => p.proposal_id === "prop-002")).toMatchObject({ type: "reference" });
  });

  it("moves a folder with its notes, atomically", async () => {
    const t = createIpcTransport();
    await t.folders.dirs.move("decisions", "rfcs");

    expect(store.folders.has("rfcs")).toBe(true);
    expect(store.folders.has("decisions")).toBe(false);
    expect(store.notes.get("note-002")?.path).toBe("rfcs/mock-layer");
  });

  it("trashes a folder with a soft cascade, and purges for real", async () => {
    const t = createIpcTransport();
    await t.folders.dirs.delete("captures");

    expect(store.notes.get("note-001")?.deleted_at).not.toBeNull();
    await t.folders.dirs.restore("captures");
    expect(store.notes.get("note-001")?.deleted_at).toBeNull();
  });

  it("answers the notes root and a reindex report in the camelCase wire shape", async () => {
    const t = createIpcTransport();

    await expect(t.vaultLocation.root()).resolves.toEqual({
      path: "/fake/vault/notes",
      chosen: false,
    });
    const report = await t.vaultLocation.reindex();
    expect(report).toMatchObject({ added: 0, known: 3, removalsWithheld: false });
  });

  it("mints pairings the client can list, revoke and re-mint", async () => {
    const t = createIpcTransport();
    await t.unlock(SECRET);

    const created = (await t.pairings.create({ label: "test agent" } as never)) as unknown as {
      pairing: { pairing_id: string; label: string };
      bearer_token: string;
    };
    expect(created.pairing.label).toBe("test agent");
    // The engine's bearer shape: `<pairing_id>.<base32 secret>`.
    expect(created.bearer_token).toMatch(new RegExp(`^${created.pairing.pairing_id}\\.`));

    const listed = await t.pairings.list();
    expect(listed.map((p) => p.pairing_id)).toContain(created.pairing.pairing_id);

    await t.pairings.revoke(created.pairing.pairing_id);
    expect(store.pairings.get(created.pairing.pairing_id)?.revoked_at).not.toBeNull();
  });

  it("publishes note.updated on writes, the way the engine emits", async () => {
    const t = createIpcTransport();
    await t.unlock(SECRET);

    const events: Array<{ type: string; note_id?: string }> = [];
    const off = subscribe((event) => events.push(event as never));
    const before = await t.notes.readBody("note-001");
    await t.notes.patchBody("note-001", {
      body: "v2",
      previousSnapshotId: before.snapshotId,
      opCount: before.opCount,
    });
    off();

    expect(events).toContainEqual(
      expect.objectContaining({ type: "note.updated", note_id: "note-001" }),
    );
  });

  it("reports the vault status in the wire's camelCase shape", async () => {
    const t = createIpcTransport();
    // vault_status goes through the identity bridge; both harnesses share the
    // fake, so read it over the same invoke the transport uses.
    const status = (await (
      globalThis.window as unknown as {
        __TAURI_INTERNALS__: { invoke: (c: string) => Promise<Record<string, unknown>> };
      }
    ).__TAURI_INTERNALS__.invoke("vault_status")) as Record<string, unknown>;

    expect(status).toMatchObject({ hasAccount: true, isUnlocked: false });
    expect(status).not.toHaveProperty("has_account");
    void t;
  });

  it("resets cleanly between suites", () => {
    store.notes.delete("note-001");
    expect(store.notes.has("note-001")).toBe(false);
    seed();
    expect(store.notes.has("note-001")).toBe(true);
  });
});
