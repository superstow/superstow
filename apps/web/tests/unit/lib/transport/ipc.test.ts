/**
 * The desktop transport's contract, exercised without a Tauri process.
 *
 * What is worth asserting here is the seam's behaviour, not that `invoke` was
 * called — so these check the argument shape the Rust side deserialises, the
 * error translation the rest of the app depends on, and the two refusals that
 * are security properties rather than conveniences.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...args: unknown[]) => invoke(...args) }));

const { createIpcTransport } = await import("@/lib/transport/ipc");
const { TransportLockedError } = await import("@/lib/transport/errors");

describe("IpcTransport", () => {
  beforeEach(() => {
    invoke.mockReset();
    invoke.mockResolvedValue(undefined);
  });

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

  it("rejects hosted-only domains instead of returning empty data", async () => {
    const t = createIpcTransport();

    expect(() => (t.billing as { get: () => unknown }).get()).toThrow(
      /not available on the desktop/,
    );
    expect(() => (t.siteConfig as { get: () => unknown }).get()).toThrow(
      /not available on the desktop/,
    );
  });
});
