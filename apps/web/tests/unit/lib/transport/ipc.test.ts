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

  it("rejects hosted-only and deferred domains instead of returning empty data", async () => {
    const t = createIpcTransport();
    expect(() => (t.billing as unknown as { checkout: () => unknown }).checkout()).toThrow(
      /not available on the desktop/,
    );
    expect(() => (t.pairings as unknown as { list: () => unknown }).list()).toThrow(
      /not available on the desktop/,
    );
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
});
