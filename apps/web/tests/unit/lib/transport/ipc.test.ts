/**
 * The desktop transport's contract, exercised without a Tauri process.
 *
 * What is worth asserting here is the seam's behaviour, not that `invoke` was
 * called — so these check the argument shape the Rust side deserialises, the
 * error translation the rest of the app depends on, and the two refusals that
 * are security properties rather than conveniences.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { TransportLockedError } from "@/lib/transport/errors";
import { createIpcTransport } from "@/lib/transport/ipc";

// Tauri's `invoke` is a thin wrapper over `window.__TAURI_INTERNALS__.invoke`.
// Stubbing that global exercises the real wrapper rather than mocking the module
// away, and matches how the app actually reaches Rust.
const invoke = vi.fn();
beforeEach(() => {
  invoke.mockReset();
  invoke.mockResolvedValue(undefined);
  (globalThis as unknown as { window: { __TAURI_INTERNALS__: unknown } }).window = {
    __TAURI_INTERNALS__: { invoke: (cmd: string, args: unknown) => invoke(cmd, args) },
  } as never;
});

describe("IpcTransport", () => {
  it("sends a plaintext body, never ciphertext or a key", async () => {
    invoke.mockResolvedValue({ note_id: "n1" });
    const t = createIpcTransport();

    await t.notes.createNote({ type: "capture", body: "hello vault" });

    const [command, args] = invoke.mock.calls[0] as [string, Record<string, unknown>];
    expect(command).toBe("create_note");
    const payload = JSON.stringify(args);
    expect(payload).toContain("hello vault");
    // The whole point of the boundary: nothing key-shaped crosses it.
    expect(payload).not.toMatch(/ciphertext|contentKey|content_key/i);
  });

  it("carries a null body through as a placeholder rather than an empty string", async () => {
    invoke.mockResolvedValue({ note_id: "n1" });
    const t = createIpcTransport();

    await t.notes.createNote({ type: "capture", body: null });

    const [, args] = invoke.mock.calls[0] as [string, { input: { body: unknown } }];
    expect(args.input.body).toBeNull();
  });

  it("translates a locked vault into the error the app already routes on", async () => {
    invoke.mockRejectedValue({ code: "locked" });
    const t = createIpcTransport();

    await expect(t.notes.readBody("n1")).rejects.toBeInstanceOf(TransportLockedError);
  });

  it("preserves the message on other command failures", async () => {
    invoke.mockRejectedValue({ code: "not_found", message: "no such note" });
    const t = createIpcTransport();

    await expect(t.notes.readBody("n1")).rejects.toThrow("no such note");
  });

  it("refuses raw key bytes on unlock", async () => {
    const t = createIpcTransport();

    await expect(t.unlock({ key: new Uint8Array(32) })).rejects.toThrow(/raw key bytes/);
    expect(invoke).not.toHaveBeenCalled();
  });

  it("ships the passphrase for Rust to derive from, and holds no key itself", async () => {
    const t = createIpcTransport();
    const kdfParams = {
      algorithm: "argon2id",
      v: 19,
      t: 2,
      m: 19456,
      p: 1,
      salt: "AAAA",
    } as const;

    await t.unlock({ passphrase: "correct horse", kdfParams });

    const [command, args] = invoke.mock.calls[0] as [string, Record<string, unknown>];
    expect(command).toBe("unlock");
    expect(args.passphrase).toBe("correct horse");
    // No derived material is computed on this side to send along.
    expect(JSON.stringify(args)).not.toMatch(/\bkey\b/i);
  });

  it("reports the vault open after unlock and closed after lock", async () => {
    const t = createIpcTransport();
    // The unlock bit mirrors Rust and is deliberately process-wide — there is
    // one vault per app — so start from a known state rather than assuming one.
    t.lock();
    expect(t.isUnlocked()).toBe(false);

    invoke.mockResolvedValueOnce("ACRN-LOCAL");
    await t.unlock({
      passphrase: "correct horse",
      kdfParams: { algorithm: "argon2id", v: 19, t: 2, m: 19456, p: 1, salt: "AAAA" } as const,
    });
    // The route guard reads this synchronously; with no writer it stayed false
    // and every app route bounced to the unlock screen forever.
    expect(t.isUnlocked()).toBe(true);

    t.lock();
    expect(t.isUnlocked()).toBe(false);
  });

  it("sends only the passphrase to unlock", async () => {
    invoke.mockResolvedValue("ACRN-LOCAL");
    const t = createIpcTransport();
    await t.unlock({
      passphrase: "correct horse",
      kdfParams: { algorithm: "argon2id", v: 19, t: 2, m: 19456, p: 1, salt: "AAAA" } as const,
    });

    const [command, args] = invoke.mock.calls[0] as [string, Record<string, unknown>];
    expect(command).toBe("unlock");
    // Rust reads the KDF parameters from the stored account row; sending them
    // implied a contract the command never had.
    expect(args).toEqual({ passphrase: "correct horse" });
  });

  it("asks for notes with the options object the gateway is typed for", async () => {
    invoke.mockResolvedValue([]);
    const t = createIpcTransport();

    await t.notes.list();
    const [, first] = invoke.mock.calls[0] as [string, Record<string, unknown>];
    expect(first).toEqual({ includeDeleted: false });

    await t.notes.list({ include_deleted: true });
    const [, second] = invoke.mock.calls[1] as [string, Record<string, unknown>];
    expect(second).toEqual({ includeDeleted: true });
  });

  it("carries frontmatter through create so a typed note keeps its defaults", async () => {
    invoke.mockResolvedValue({ note_id: "n1" });
    const t = createIpcTransport();

    await t.notes.createNote({
      type: "capture",
      body: "hi",
      frontmatter: { date: "2026-07-25" },
    });

    const [, args] = invoke.mock.calls[0] as [string, { input: { frontmatter: unknown } }];
    expect(args.input.frontmatter).toEqual({ date: "2026-07-25" });
  });

  it("maps a rust error code onto the shape the app already branches on", async () => {
    invoke.mockRejectedValue({ code: "conflict", message: "moved on", details: { head: "op-9" } });
    const t = createIpcTransport();

    await expect(t.notes.readBody("n1")).rejects.toMatchObject({
      code: "conflict",
      message: "moved on",
    });
  });

  it("rejects hosted-only and deferred domains instead of returning empty data", async () => {
    const t = createIpcTransport();
    expect(() => (t.billing as unknown as { checkout: () => unknown }).checkout()).toThrow(
      /not available on the desktop/,
    );
    // NB `pairings.list` is deliberately absent here: it is a local read, and
    // its own test below asserts it answers rather than throws.
    expect(() => (t.sessions as unknown as { list: () => unknown }).list()).toThrow(
      /not available on the desktop/,
    );
  });

  it("reviews: reads a proposal body and reports a decrypt failure as a state", async () => {
    const t = createIpcTransport();
    invoke.mockResolvedValueOnce({ body: "proposed text" });
    expect(await t.proposals.readBody({ proposal_id: "p1" } as never)).toEqual({
      body: "proposed text",
    });
    invoke.mockResolvedValueOnce({ decryptError: "wrong_key" });
    expect(await t.proposals.readBody({ proposal_id: "p2" } as never)).toHaveProperty(
      "decryptError",
    );
  });

  it("reviews: accept sends the reviewer's edited body", async () => {
    invoke.mockResolvedValue("note-1");
    const t = createIpcTransport();
    await t.proposals.accept({ proposal: { proposal_id: "p1" }, body: "edited" } as never);
    const [command, args] = invoke.mock.calls[0] as [string, { input: { body: string } }];
    expect(command).toBe("accept_proposal");
    expect(args.input.body).toBe("edited");
  });
  /**
   * Folder trust and pairings are LOCAL tables, not hosted features. They were
   * stubbed as hosted-only, and because the sidebar, the note pane and both
   * reviewing panels read them eagerly on mount, the stubs took three of the
   * four surfaces down at boot rather than degrading.
   */
  it("answers folder trust locally instead of throwing", async () => {
    invoke.mockResolvedValue([{ folder_path: "projects", auto_accept: true }]);
    const t = createIpcTransport();

    await expect(t.folders.settings.list()).resolves.toEqual([
      { folder_path: "projects", auto_accept: true },
    ]);
    expect(invoke).toHaveBeenCalledWith("list_folder_settings", {});
  });

  it("sends the camelCase argument names the trust commands deserialise", async () => {
    invoke.mockResolvedValue({ folder_path: "projects", auto_accept: true });
    const t = createIpcTransport();

    await t.folders.settings.upsert("projects", true);
    expect(invoke).toHaveBeenCalledWith("upsert_folder_setting", {
      folderPath: "projects",
      autoAccept: true,
    });

    await t.folders.settings.delete("projects");
    expect(invoke).toHaveBeenLastCalledWith("delete_folder_setting", { folderPath: "projects" });
  });

  it("reads the local account so the settings page can render", async () => {
    invoke.mockResolvedValue({ account_id: "ACRN-1", status: "active", created_at: "2026-01-01" });
    const t = createIpcTransport();

    await expect(t.account.get()).resolves.toMatchObject({ account_id: "ACRN-1" });
    expect(invoke).toHaveBeenCalledWith("get_account", {});
  });

  it("lists pairings locally so a proposal can name where it came from", async () => {
    invoke.mockResolvedValue([{ pairing_id: "prg_1", label: "local development" }]);
    const t = createIpcTransport();

    const pairings = await t.pairings.list();
    expect(pairings).toHaveLength(1);
    expect(invoke).toHaveBeenCalledWith("list_pairings", {});
  });

  /**
   * Pairing is minted in Rust, so only the label crosses. The escrow material a
   * browser would compute is ignored here — the content key never reaches the
   * webview, which is the desktop's whole point.
   */
  it("mints a pairing from the label alone, wrapping in Rust", async () => {
    invoke.mockResolvedValue({ pairing: { pairing_id: "prg_1" }, bearer_token: "prg_1.secret" });
    const t = createIpcTransport();

    const created = await t.pairings.create({
      label: "my laptop",
      wrapped_content_key: "ignored",
      pairing_key: "ignored",
      ttl_days: 90,
    } as never);

    // The label and the expiry cross; the escrow material does not.
    expect(invoke).toHaveBeenCalledWith("create_pairing", { label: "my laptop", ttlDays: 90 });
    expect(created.bearer_token).toBe("prg_1.secret");
  });

  /**
   * A caller that says nothing about expiry gets a bearer that never expires,
   * which is what every caller written before expiry existed sends.
   */
  it("mints a never-expiring pairing when no ttl is given", async () => {
    invoke.mockResolvedValue({ pairing: { pairing_id: "prg_2" }, bearer_token: "prg_2.secret" });
    const t = createIpcTransport();

    await t.pairings.create({ label: "no ttl" } as never);

    expect(invoke).toHaveBeenCalledWith("create_pairing", { label: "no ttl", ttlDays: null });
  });

  it("re-mints a pairing without disturbing it", async () => {
    invoke.mockResolvedValue({ pairing: { pairing_id: "prg_1" }, bearer_token: "prg_1.rotated" });
    const t = createIpcTransport();

    const rotated = await t.pairings.remint("prg_1", 30);

    expect(invoke).toHaveBeenCalledWith("remint_pairing", { pairingId: "prg_1", ttlDays: 30 });
    expect(rotated.bearer_token).toBe("prg_1.rotated");
  });

  it("revokes a pairing so a leaked bearer stops working", async () => {
    invoke.mockResolvedValue(null);
    const t = createIpcTransport();
    await t.pairings.revoke("prg_1");
    expect(invoke).toHaveBeenCalledWith("revoke_pairing", { pairingId: "prg_1" });
  });

  /**
   * Refused rather than stubbed with placeholder material: since the content key
   * became random and wrapped, deriving one from a passphrase yields the KEK —
   * the wrong key. A surface that quietly returns the wrong thing is worse than
   * one that refuses.
   */
  it("refuses to wrap a content key in the webview", async () => {
    const t = createIpcTransport();
    expect(() => t.pairings.wrapContentKey({} as never)).toThrow(
      /not available on the desktop app/,
    );
  });

  /**
   * Drafts moved from an in-memory map to sealed files in Rust. The gateway
   * contract did not change, so what is worth asserting is that it now leaves
   * the webview at all — an in-memory gateway would satisfy every type while
   * silently losing work on relaunch.
   */
  it("persists drafts through Rust rather than holding them in memory", async () => {
    invoke.mockResolvedValue(null);
    const t = createIpcTransport();
    const draft = {
      proposalId: "prop_1",
      body: "half-written",
      frontmatter: {},
      path: null,
      updatedAt: 1,
    };

    await t.drafts.save(draft);
    expect(invoke).toHaveBeenLastCalledWith("save_draft", { draft });

    await t.drafts.load("prop_1");
    expect(invoke).toHaveBeenLastCalledWith("load_draft", { proposalId: "prop_1" });

    await t.drafts.delete("prop_1");
    expect(invoke).toHaveBeenLastCalledWith("delete_draft", { proposalId: "prop_1" });
  });

  it("surfaces a locked vault when saving a draft, rather than dropping it", async () => {
    invoke.mockRejectedValue({ code: "locked" });
    const t = createIpcTransport();

    // The web gateway throws here too: a silent failure would look like a save.
    await expect(
      t.drafts.save({ proposalId: "p", body: "x", frontmatter: {}, path: null, updatedAt: 1 }),
    ).rejects.toBeInstanceOf(TransportLockedError);
  });

  it("routes the whole folder lifecycle to the local engine", async () => {
    invoke.mockResolvedValue({ folder_path: "archive", deleted_at: null });
    const t = createIpcTransport();

    await t.folders.dirs.move("projects", "archive");
    expect(invoke).toHaveBeenLastCalledWith("move_folder", { from: "projects", to: "archive" });

    await t.folders.dirs.restore("projects");
    expect(invoke).toHaveBeenLastCalledWith("restore_folder", { folderPath: "projects" });

    await t.folders.dirs.purge("projects");
    expect(invoke).toHaveBeenLastCalledWith("purge_folder", { folderPath: "projects" });
  });

  /**
   * A single absent method needs a throwing *function*, not the domain Proxy:
   * that Proxy sits over `{}`, which serves property access but is not callable,
   * so in a method slot it failed with "is not a function" and buried the real
   * reason. These are the four slots where part of a gateway is local.
   */
  it("names the missing capability for a part-local gateway, not 'is not a function'", async () => {
    const t = createIpcTransport();
    for (const [what, invokeIt] of [
      // Op history has no caller on either client: the editor reads whole
      // bodies. It stays absent rather than being built speculatively.
      ["op history", () => t.notes.opsSince("n1", "op-0")],
    ] as const) {
      expect(invokeIt, what).toThrow(new RegExp(`${what} is not available on the desktop app`));
    }
  });
});
