import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { api } from "@/lib/api/client";
import { ApiErrorResponse } from "@/lib/api/errors";
import { install } from "@/lib/api/mock/install";
import { SEED_ACCOUNT_NUMBER, SEED_KDF_PARAMS, SEED_PASSPHRASE, seed } from "@/lib/api/mock/seed";
import {
  adForSnapshot,
  computePassphraseHash,
  decryptEnvelope,
  defaultKdfParams,
  deriveContentKey,
  encryptEnvelope,
} from "@/lib/crypto";
import { ACCOUNT_NUMBER_STRICT_REGEX } from "@/lib/recovery-card";
import { sessionStore } from "@/lib/session";

const originalFetch = globalThis.fetch;

beforeEach(async () => {
  (globalThis as { window?: object }).window ??= {};
  (window as unknown as Record<string, unknown>).__mvMockLatency = false;
  await install(); // installs the wrapper and seeds the store
  sessionStore.signOut();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  delete (window as unknown as Record<string, unknown>).__mvMockFail;
  sessionStore.signOut();
});

describe("mock API — auth", () => {
  it("logs in with the seeded account and returns a bearer token", async () => {
    const hash = await computePassphraseHash(SEED_PASSPHRASE, SEED_KDF_PARAMS);
    const res = await api.auth.login({ account_id: SEED_ACCOUNT_NUMBER, passphrase_hash: hash });
    expect(res.account.account_id).toBe(SEED_ACCOUNT_NUMBER);
    expect(res.bearer_token).toBeTruthy();
    expect(res.session.is_current).toBe(true);
  });

  it("'stay signed in' (remember) maps to a longer session than remember=false", async () => {
    const hash = await computePassphraseHash(SEED_PASSPHRASE, SEED_KDF_PARAMS);
    const long = await api.auth.login({
      account_id: SEED_ACCOUNT_NUMBER,
      passphrase_hash: hash,
      remember: true,
    });
    const short = await api.auth.login({
      account_id: SEED_ACCOUNT_NUMBER,
      passphrase_hash: hash,
      remember: false,
    });
    const horizonDays = (iso: string | null | undefined) =>
      (new Date(iso ?? "").getTime() - Date.now()) / (24 * 60 * 60 * 1000);
    expect(horizonDays(long.session.expires_at)).toBeGreaterThan(30);
    expect(horizonDays(short.session.expires_at)).toBeLessThan(2);
  });

  it("rejects login with a wrong passphrase using a vague error code", async () => {
    await expect(
      api.auth.login({ account_id: SEED_ACCOUNT_NUMBER, passphrase_hash: "wrong" }),
    ).rejects.toMatchObject({ code: "not_authenticated" });
  });

  it("returns kdf_params for a known account, vague-error for unknown", async () => {
    const res = await api.auth.loginParams(SEED_ACCOUNT_NUMBER);
    expect(res.kdf_params.algorithm).toBe("argon2id");
    await expect(api.auth.loginParams("ACRN-FAKE-FAKE-FAKE-FAKE")).rejects.toMatchObject({
      code: "not_found",
    });
  });

  it("signup mints a new account with a Crockford-base32 ACRN id", async () => {
    const params = defaultKdfParams();
    const hash = await computePassphraseHash("newpassphrase-strong", params);
    const res = await api.auth.signup({ passphrase_hash: hash, kdf_params: params });
    // Use the shared validator so the mock generator and the validators can't
    // drift to different alphabets (the RFC 4648 vs Crockford bug).
    expect(res.account.account_id).toMatch(ACCOUNT_NUMBER_STRICT_REGEX);
    expect(res.bearer_token).toBeTruthy();
  });

  it("post-signup, subsequent requests authenticate as the new account", async () => {
    const params = defaultKdfParams();
    const hash = await computePassphraseHash("newpassphrase-strong", params);
    const signed = await api.auth.signup({ passphrase_hash: hash, kdf_params: params });
    sessionStore.signIn(signed.bearer_token, signed.account.account_id);
    const me = await api.account.get();
    expect(me.account_id).toBe(signed.account.account_id);
    expect(me.account_id).not.toBe(SEED_ACCOUNT_NUMBER);
  });
});

describe("mock API — notes", () => {
  it("lists the seeded notes for the authenticated account", async () => {
    const notes = await api.notes.list();
    expect(notes.length).toBe(3);
    expect(notes.map((n) => n.type).sort()).toEqual(["capture", "decision", "project"]);
  });

  it("the seeded note body is real ciphertext, decryptable with the seed content key", async () => {
    const snapshot = await api.notes.get("note-001");
    const contentKey = await deriveContentKey(SEED_PASSPHRASE, SEED_KDF_PARAMS);
    const ad = adForSnapshot(snapshot.note_id, snapshot.snapshot_id);
    const plaintext = decryptEnvelope(snapshot.ciphertext, contentKey, ad);
    expect(new TextDecoder().decode(plaintext)).toContain("First capture body");
  });

  it("creates a note and reads it back", async () => {
    const created = await api.notes.create({
      type: "capture",
      initial_snapshot: {
        ciphertext: "Y2lwaGVy",
        nonce: "nonce",
        associated_data: "ad",
        op_count: 0,
      },
      initial_ops: [],
    });
    const fetched = await api.notes.get(created.note_id);
    expect(fetched.note_id).toBe(created.note_id);
    expect(fetched.ciphertext).toBe("Y2lwaGVy");
  });

  it("create preserves the client snapshot_id so a new note decrypts on read", async () => {
    // Mirrors the real create flow: the body is encrypted with AD bound to the
    // client-minted (note_id, snapshot_id). The mock must keep that snapshot_id
    // (the real server does) or the read rebuilds the wrong AD and decryption
    // fails with crypto.ad_mismatch.
    const contentKey = await deriveContentKey(SEED_PASSPHRASE, SEED_KDF_PARAMS);
    const noteId = "note-ad-roundtrip";
    const snapshotId = "snap-ad-roundtrip";
    const ad = adForSnapshot(noteId, snapshotId);
    const ciphertext = encryptEnvelope(new TextEncoder().encode("fresh note body"), contentKey, ad);

    const created = await api.notes.create({
      note_id: noteId,
      type: "capture",
      initial_snapshot: {
        snapshot_id: snapshotId,
        ciphertext,
        nonce: "",
        associated_data: "",
        op_count: 0,
      },
      initial_ops: [],
    });

    const fetched = await api.notes.get(created.note_id);
    expect(fetched.snapshot_id).toBe(snapshotId);
    const plain = decryptEnvelope(
      fetched.ciphertext,
      contentKey,
      adForSnapshot(fetched.note_id, fetched.snapshot_id),
    );
    expect(new TextDecoder().decode(plain)).toBe("fresh note body");
  });

  it("returns 409 conflict when patching with a stale snapshot id", async () => {
    const notes = await api.notes.list();
    const noteId = notes[0]!.note_id;

    await expect(
      api.notes.patch(noteId, {
        previous_snapshot_id: "snap-stale-id",
        snapshot: {
          snapshot_id: "snap-new-id",
          ciphertext: "new",
          nonce: "n",
          associated_data: "ad",
          op_count: 1,
        },
        ops: [],
      }),
    ).rejects.toMatchObject({ code: "conflict" });
  });

  it("updates note metadata via PATCH /notes/:id/metadata", async () => {
    const updated = await api.notes.updateMetadata("note-001", { path: "inbox/today" });
    expect(updated.note_id).toBe("note-001");
    expect(updated.path).toBe("inbox/today");
    const list = await api.notes.list();
    expect(list.find((n) => n.note_id === "note-001")?.path).toBe("inbox/today");
  });

  it("returns 404 when patching metadata of an unknown note", async () => {
    await expect(
      api.notes.updateMetadata("note-missing", { path: "anywhere" }),
    ).rejects.toMatchObject({ code: "not_found" });
  });

  it("list({ include_deleted }) returns soft-deleted records too", async () => {
    await api.notes.delete("note-001");
    const live = await api.notes.list();
    expect(live.find((n) => n.note_id === "note-001")).toBeUndefined();
    const all = await api.notes.list({ include_deleted: true });
    expect(all.find((n) => n.note_id === "note-001")?.deleted_at).not.toBeNull();
  });

  it("restore clears deleted_at and reappears in the live list", async () => {
    await api.notes.delete("note-003");
    const restored = await api.notes.restore("note-003");
    expect(restored.deleted_at).toBeNull();
    const live = await api.notes.list();
    expect(live.find((n) => n.note_id === "note-003")).toBeDefined();
  });

  it("purge removes the note entirely; subsequent reads 404", async () => {
    await api.notes.delete("note-001");
    await api.notes.purge("note-001");
    const all = await api.notes.list({ include_deleted: true });
    expect(all.find((n) => n.note_id === "note-001")).toBeUndefined();
    await expect(api.notes.get("note-001")).rejects.toMatchObject({ code: "not_found" });
  });
});

describe("mock API — proposals & pairings", () => {
  it("accepts a pending proposal and transitions it to accepted", async () => {
    const before = await api.proposals.list("pending");
    expect(before.length).toBe(3);
    // prop-003 is seeded with the force-conflict flag — accepting it
    // would 409. Pick the first non-conflict proposal in the list.
    const target = before.find((p) => p.proposal_id !== "prop-003");
    expect(target).toBeDefined();
    const accepted = await api.proposals.accept(target!.proposal_id, {});
    expect(accepted.status).toBe("accepted");
    expect(accepted.resolved_at).not.toBeNull();
  });

  it("lists MCP pairings without leaking bearer tokens", async () => {
    const pairings = await api.pairings.list();
    expect(pairings.length).toBe(1);
    expect(pairings[0]).not.toHaveProperty("bearer_token");
    expect(pairings[0]).not.toHaveProperty("wrapped_content_key");
  });
});

describe("mock API — config & infra", () => {
  it("returns site config with billing enabled and the four pricing tiers", async () => {
    const config = await api.siteConfig.get();
    expect(config.billing_enabled).toBe(true);
    expect(config.pricing?.tiers).toHaveLength(4);
  });

  it("honours failure injection: forced rate_limited surfaces as ApiErrorResponse", async () => {
    (window as unknown as Record<string, unknown>).__mvMockFail = "rate_limited";
    await expect(api.account.get()).rejects.toBeInstanceOf(ApiErrorResponse);
  });

  it("seed() restores the fixture state after destructive operations", async () => {
    await api.notes.delete("note-001");
    expect((await api.notes.list()).length).toBe(2);
    await seed();
    expect((await api.notes.list()).length).toBe(3);
  });
});

describe("mock API — folder move", () => {
  it("cascades descendant note paths and moves the marker atomically", async () => {
    await api.notes.create({
      type: "capture",
      note_id: "note-mv",
      initial_snapshot: {
        snapshot_id: "snap-mv",
        ciphertext: "Y2lwaGVy",
        nonce: "",
        associated_data: "",
        op_count: 0,
      },
      initial_ops: [],
    });
    await api.notes.updateMetadata("note-mv", { path: "src/deep/leaf" });
    await api.folders.dirs.create("src");

    await api.folders.dirs.move("src", "archive/src");

    const moved = (await api.notes.list()).find((x) => x.note_id === "note-mv");
    expect(moved?.path).toBe("archive/src/deep/leaf");
    const dirs = await api.folders.dirs.list({ include_deleted: true });
    expect(dirs.some((f) => f.folder_path === "archive/src" && f.deleted_at === null)).toBe(true);
    expect(dirs.some((f) => f.folder_path === "src")).toBe(false);
  });

  it("rejects a move onto an already-occupied folder with 409 conflict", async () => {
    await api.folders.dirs.create("a");
    await api.folders.dirs.create("b/a");
    await expect(api.folders.dirs.move("a", "b/a")).rejects.toMatchObject({ code: "conflict" });
  });
});
