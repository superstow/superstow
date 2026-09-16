/**
 * The desktop control plane: opening the vault, and what that leaves behind.
 *
 * Asserts the shared unlock mirror directly rather than `transport.isUnlocked()`:
 * `VITE_DESKTOP` is unset under vitest, so the exported `transport` singleton is
 * the HTTP one. The mirror is what the desktop transport and the route guard
 * both read.
 *
 * Every path has to set *both* halves — the session store (which gates the
 * chrome) and the unlock mirror (which gates the route guard). Setting one
 * without the other yields a half-open app, which is exactly the bug that
 * shipped when keychain auto-unlock adopted a key but no session.
 *
 * Stubs `window.__TAURI_INTERNALS__` rather than mocking the module, so the real
 * `invoke` wrapper runs — the same approach as the transport tests.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  createLocalVault,
  createVaultWithPassphrase,
  openVaultWithPassphrase,
  restoreSession,
  sendHeartbeat,
  tryKeychainUnlock,
} from "@/lib/desktop/vault";
import { sessionStore } from "@/lib/session";
import { isUnlockedNow, setUnlocked } from "@/lib/transport/ipc-call";

const invoke = vi.fn();

beforeEach(() => {
  invoke.mockReset();
  (globalThis as unknown as { window: { __TAURI_INTERNALS__: unknown } }).window = {
    __TAURI_INTERNALS__: { invoke: (cmd: string, args: unknown) => invoke(cmd, args) },
  } as never;
  sessionStore.signOut();
  setUnlocked(false);
});

describe("opening the local vault", () => {
  it("creates a keychain vault with no passphrase and marks the app open", async () => {
    invoke.mockResolvedValue("ACRN-LOCAL-1");

    const accountId = await createLocalVault();

    expect(invoke).toHaveBeenCalledWith("create_local_vault", {});
    expect(accountId).toBe("ACRN-LOCAL-1");
    expect(sessionStore.getStatus()).toBe("authenticated");
    expect(sessionStore.accountId()).toBe("ACRN-LOCAL-1");
    expect(isUnlockedNow()).toBe(true);
  });

  it("falls back to a passphrase when there is no keyring", async () => {
    invoke.mockResolvedValue("ACRN-LOCAL-2");

    await createVaultWithPassphrase("correct horse");

    expect(invoke).toHaveBeenCalledWith("signup", { passphrase: "correct horse" });
    expect(sessionStore.getStatus()).toBe("authenticated");
    expect(isUnlockedNow()).toBe(true);
  });

  it("opens an existing passphrase vault", async () => {
    invoke.mockResolvedValue("ACRN-LOCAL-3");

    await openVaultWithPassphrase("correct horse");

    expect(invoke).toHaveBeenCalledWith("unlock", { passphrase: "correct horse" });
    expect(sessionStore.accountId()).toBe("ACRN-LOCAL-3");
    expect(isUnlockedNow()).toBe(true);
  });

  it("leaves the app closed when the passphrase is refused", async () => {
    invoke.mockRejectedValue({
      code: "invalid_input",
      message: "that passphrase does not open it",
    });

    await expect(openVaultWithPassphrase("wrong")).rejects.toMatchObject({
      code: "invalid_input",
    });

    // Nothing half-applied: no session, and the guard still says locked.
    expect(sessionStore.getStatus()).toBe("anonymous");
    expect(isUnlockedNow()).toBe(false);
  });
});

describe("keychain unlock", () => {
  it("adopts the session it reports when the keyring opened the vault", async () => {
    invoke.mockImplementation((command: string) =>
      command === "try_keychain_unlock"
        ? Promise.resolve("automatic")
        : Promise.resolve({
            hasAccount: true,
            isUnlocked: true,
            accountId: "ACRN-KC",
            hasPassphrase: false,
          }),
    );

    expect(await tryKeychainUnlock()).toBe("automatic");
    // The bug this guards: recovering a key without adopting the session left
    // every scoped command failing, in an app that looked unlocked.
    expect(sessionStore.accountId()).toBe("ACRN-KC");
    expect(isUnlockedNow()).toBe(true);
  });

  it("reports why a prompt is needed without opening anything", async () => {
    invoke.mockResolvedValue("prompt_no_backend");

    expect(await tryKeychainUnlock()).toBe("prompt_no_backend");
    expect(sessionStore.getStatus()).toBe("anonymous");
    expect(isUnlockedNow()).toBe(false);
  });
});

describe("restoring after a reload", () => {
  it("adopts an open vault", () => {
    expect(
      restoreSession({
        hasAccount: true,
        isUnlocked: true,
        accountId: "ACRN-RELOAD",
        hasPassphrase: false,
      }),
    ).toBe(true);
    expect(sessionStore.accountId()).toBe("ACRN-RELOAD");
    expect(isUnlockedNow()).toBe(true);
  });

  it("does not adopt a closed one", () => {
    expect(
      restoreSession({
        hasAccount: true,
        isUnlocked: false,
        accountId: "ACRN-RELOAD",
        hasPassphrase: false,
      }),
    ).toBe(false);
    expect(sessionStore.getStatus()).toBe("anonymous");
    expect(isUnlockedNow()).toBe(false);
  });
});

describe("heartbeat", () => {
  it("mirrors the lock that an expired idle timer performed", async () => {
    invoke.mockResolvedValue("ACRN-HB");
    await createLocalVault();
    expect(isUnlockedNow()).toBe(true);

    invoke.mockResolvedValue(false);
    expect(await sendHeartbeat(false)).toBe(false);
    // The guard must learn about a lock it did not initiate.
    expect(isUnlockedNow()).toBe(false);
  });
});
