import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { api } from "@/lib/api/client";
import { ApiErrorResponse } from "@/lib/api/errors";
import { install } from "@/lib/api/mock/install";
import { SEED_ACCOUNT_NUMBER, SEED_PASSPHRASE_HASH, seed } from "@/lib/api/mock/seed";

const originalFetch = globalThis.fetch;

beforeEach(() => {
  (globalThis as { window?: object }).window ??= {};
  (window as unknown as Record<string, unknown>).__mvMockLatency = false;
  install(); // installs the wrapper and seeds the store
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  delete (window as unknown as Record<string, unknown>).__mvMockFail;
});

describe("mock API", () => {
  it("logs in with the seeded account and returns a bearer token", async () => {
    const res = await api.sessions.create({
      account_id: SEED_ACCOUNT_NUMBER,
      passphrase_hash: SEED_PASSPHRASE_HASH,
    });
    expect(res.account.account_id).toBe(SEED_ACCOUNT_NUMBER);
    expect(res.bearer_token).toBeTruthy();
    expect(res.session.is_current).toBe(true);
  });

  it("rejects login with a wrong passphrase using a vague error code", async () => {
    await expect(
      api.sessions.create({ account_id: SEED_ACCOUNT_NUMBER, passphrase_hash: "wrong" }),
    ).rejects.toMatchObject({ code: "not_authenticated" });
  });

  it("lists the seeded notes for the authenticated account", async () => {
    const notes = await api.notes.list();
    expect(notes.length).toBe(3);
    expect(notes.map((n) => n.type).sort()).toEqual(["capture", "decision", "project"]);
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

  it("returns 409 conflict when patching with a stale snapshot id", async () => {
    const notes = await api.notes.list();
    const noteId = notes[0]!.note_id;

    await expect(
      api.notes.patch(noteId, {
        previous_snapshot_id: "snap-stale-id",
        snapshot: {
          ciphertext: "new",
          nonce: "n",
          associated_data: "ad",
          op_count: 1,
        },
        ops: [],
      }),
    ).rejects.toMatchObject({ code: "conflict" });
  });

  it("accepts a pending proposal and transitions it to accepted", async () => {
    const before = await api.proposals.list("pending");
    expect(before.length).toBe(2);
    const accepted = await api.proposals.accept(before[0]!.proposal_id, {});
    expect(accepted.status).toBe("accepted");
    expect(accepted.resolved_at).not.toBeNull();
  });

  it("lists MCP pairings without leaking bearer tokens", async () => {
    const pairings = await api.pairings.list();
    expect(pairings.length).toBe(1);
    expect(pairings[0]).not.toHaveProperty("bearer_token");
    expect(pairings[0]).not.toHaveProperty("wrapped_content_key");
  });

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
    seed();
    expect((await api.notes.list()).length).toBe(3);
  });
});
