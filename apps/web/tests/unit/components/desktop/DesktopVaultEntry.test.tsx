/**
 * The desktop way in, and the lockout it used to cause.
 *
 * The bug these exist for: a frictionless vault's secret is generated and shown
 * to nobody, so when the idle timer locked it, this screen asked for a
 * passphrase that did not exist. There was no way back in short of restarting
 * the app — on the default path, for every user.
 *
 * Stubs `window.__TAURI_INTERNALS__` rather than mocking the module, so the real
 * `invoke` wrapper runs — the same approach as the transport and vault tests.
 * Unlike those, it assigns onto the existing window instead of replacing it:
 * these tests render, and Solid's event delegation needs the real jsdom window.
 */

import { render, waitFor } from "@solidjs/testing-library";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DesktopVaultEntry } from "@/components/desktop/DesktopVaultEntry";
import { sessionStore } from "@/lib/session";
import { setUnlocked } from "@/lib/transport/ipc-call";

const invoke = vi.fn();

/** A vault that exists and is closed — what an idle lock leaves behind. */
const LOCKED = { hasAccount: true, isUnlocked: false, accountId: "ACRN-LOCKED" };

beforeEach(() => {
  invoke.mockReset();
  (window as unknown as { __TAURI_INTERNALS__: unknown }).__TAURI_INTERNALS__ = {
    invoke: (cmd: string, args: unknown) => invoke(cmd, args),
  };
  sessionStore.signOut();
  setUnlocked(false);
});

describe("a locked keychain vault", () => {
  it("offers to re-open rather than asking for a passphrase nobody has", async () => {
    invoke.mockImplementation((command: string) =>
      command === "vault_status" ? Promise.resolve(LOCKED) : Promise.resolve("automatic"),
    );

    const { findByRole, queryByLabelText } = render(() => (
      <DesktopVaultEntry onEntered={vi.fn()} />
    ));

    // The whole point: no passphrase field, because there is no passphrase.
    expect(await findByRole("button", { name: "Unlock" })).toBeInTheDocument();
    expect(queryByLabelText("Passphrase")).not.toBeInTheDocument();
  });

  /**
   * Locking clears the user's key; it does not touch a paired agent, which
   * holds its own. The word invites the opposite reading, so the screen has to
   * say otherwise — a user wrong about who can read their notes is the failure
   * this project can least afford.
   */
  it("says that paired agents keep their access", async () => {
    invoke.mockImplementation((command: string) =>
      command === "vault_status" ? Promise.resolve(LOCKED) : Promise.resolve("automatic"),
    );

    const { findByTestId } = render(() => <DesktopVaultEntry onEntered={vi.fn()} />);
    const note = await findByTestId("agents-keep-access");
    expect(note.textContent).toMatch(/agents.*keep their own access/i);
    expect(note.textContent).toMatch(/revoke/i);
  });

  it("does not re-open until asked, so the lock is visible", async () => {
    invoke.mockImplementation((command: string) =>
      command === "vault_status" ? Promise.resolve(LOCKED) : Promise.resolve("automatic"),
    );
    const onEntered = vi.fn();

    const { findByRole } = render(() => <DesktopVaultEntry onEntered={onEntered} />);
    await findByRole("button", { name: "Unlock" });

    // Re-opening on render would mean the lock never visibly happened.
    expect(invoke).not.toHaveBeenCalledWith("try_keychain_unlock", expect.anything());
    expect(onEntered).not.toHaveBeenCalled();
  });

  it("opens from the keyring on one click", async () => {
    invoke.mockImplementation((command: string) =>
      command === "vault_status" ? Promise.resolve(LOCKED) : Promise.resolve("automatic"),
    );
    const onEntered = vi.fn();

    const { findByRole } = render(() => <DesktopVaultEntry onEntered={onEntered} />);
    await userEvent.click(await findByRole("button", { name: "Unlock" }));

    await waitFor(() => expect(onEntered).toHaveBeenCalled());
  });

  it("falls through to the passphrase form when the keyring holds nothing", async () => {
    invoke.mockImplementation((command: string) =>
      command === "vault_status"
        ? Promise.resolve(LOCKED)
        : Promise.resolve("prompt_nothing_stored"),
    );
    const onEntered = vi.fn();

    const { findByRole, findByLabelText } = render(() => (
      <DesktopVaultEntry onEntered={onEntered} />
    ));
    await userEvent.click(await findByRole("button", { name: "Unlock" }));

    // A passphrase vault reaches the same screen; only the attempt tells them
    // apart, so it must ask rather than dead-end.
    expect(await findByLabelText("Passphrase")).toBeInTheDocument();
    expect(onEntered).not.toHaveBeenCalled();
  });

  it("still asks when the keyring errors, instead of stranding the user", async () => {
    invoke.mockImplementation((command: string) =>
      command === "vault_status"
        ? Promise.resolve(LOCKED)
        : Promise.reject({ code: "internal", message: "no backend" }),
    );

    const { findByRole, findByLabelText } = render(() => <DesktopVaultEntry onEntered={vi.fn()} />);
    await userEvent.click(await findByRole("button", { name: "Unlock" }));

    expect(await findByLabelText("Passphrase")).toBeInTheDocument();
  });
});

/**
 * Setting a passphrase is the only irreversible step in the app: no reset, no
 * recovery, and on desktop it guards the only copy of the key. A typo here does
 * not lock you out for five minutes, it destroys the vault — so the form has to
 * refuse to submit until it cannot be a typo.
 */
describe("setting a passphrase on a machine with no keyring", () => {
  const NO_KEYRING = { hasAccount: false, isUnlocked: false, accountId: null };

  /** Reach the set-passphrase form: creation is refused for want of a keyring. */
  async function reachTheForm() {
    invoke.mockImplementation((command: string) =>
      command === "vault_status"
        ? Promise.resolve(NO_KEYRING)
        : Promise.reject({ code: "invalid_input", message: "no keyring" }),
    );
    const view = render(() => <DesktopVaultEntry onEntered={vi.fn()} />);
    await view.findByLabelText("Passphrase");
    return view;
  }

  it("states plainly that there is no recovery", async () => {
    const { findByTestId } = await reachTheForm();
    const warning = await findByTestId("no-reset-warning");
    expect(warning.textContent).toMatch(/no reset and no recovery/i);
  });

  it("asks for the passphrase twice", async () => {
    const { findByLabelText } = await reachTheForm();
    expect(await findByLabelText("Confirm passphrase")).toBeInTheDocument();
  });

  it("says so when the two do not match", async () => {
    const { findByLabelText, findByRole } = await reachTheForm();
    await userEvent.type(await findByLabelText("Passphrase"), "correct horse battery");
    await userEvent.type(await findByLabelText("Confirm passphrase"), "correct horse bttery");

    expect(await findByRole("alert")).toHaveTextContent(/do not match/i);
  });

  it("refuses to create the vault while the two differ", async () => {
    const { findByLabelText } = await reachTheForm();
    await userEvent.type(await findByLabelText("Passphrase"), "correct horse battery");
    await userEvent.type(await findByLabelText("Confirm passphrase"), "typo");
    invoke.mockClear();

    await userEvent.type(await findByLabelText("Confirm passphrase"), "{Enter}");

    // The whole point: a mismatched pair must never reach signup, because the
    // vault it creates could only be opened by the typo.
    expect(invoke).not.toHaveBeenCalledWith("signup", expect.anything());
  });

  it("refuses a passphrase too weak to be the only key", async () => {
    const { findByLabelText } = await reachTheForm();
    await userEvent.type(await findByLabelText("Passphrase"), "password1234");
    await userEvent.type(await findByLabelText("Confirm passphrase"), "password1234");
    invoke.mockClear();

    await userEvent.type(await findByLabelText("Confirm passphrase"), "{Enter}");

    expect(invoke).not.toHaveBeenCalledWith("signup", expect.anything());
  });

  it("creates the vault once the pair matches and is strong enough", async () => {
    const { findByLabelText } = await reachTheForm();
    const strong = "trombone haddock village 41";
    await userEvent.type(await findByLabelText("Passphrase"), strong);
    await userEvent.type(await findByLabelText("Confirm passphrase"), strong);

    invoke.mockImplementation((command: string) =>
      command === "vault_status" ? Promise.resolve(NO_KEYRING) : Promise.resolve("ACRN-NEW"),
    );
    await userEvent.type(await findByLabelText("Confirm passphrase"), "{Enter}");

    await waitFor(() => expect(invoke).toHaveBeenCalledWith("signup", { passphrase: strong }));
  });
});

describe("a first run", () => {
  it("creates the vault with nothing asked of the user", async () => {
    invoke.mockImplementation((command: string) =>
      command === "vault_status"
        ? Promise.resolve({ hasAccount: false, isUnlocked: false, accountId: null })
        : Promise.resolve("ACRN-NEW"),
    );
    const onEntered = vi.fn();

    render(() => <DesktopVaultEntry onEntered={onEntered} />);

    await waitFor(() => expect(onEntered).toHaveBeenCalled());
    expect(invoke).toHaveBeenCalledWith("create_local_vault", {});
  });

  /**
   * Regression: the creation effect used to gate on `busy()` while also setting
   * it, so every completed attempt re-triggered the effect — the probe still
   * reported no account — and it created vaults in a loop until the component
   * unmounted. Navigation happened to unmount fast enough to hide it in the
   * running app; under test it simply ran until the worker died.
   */
  it("creates exactly one vault, not one per effect pass", async () => {
    invoke.mockImplementation((command: string) =>
      command === "vault_status"
        ? Promise.resolve({ hasAccount: false, isUnlocked: false, accountId: null })
        : Promise.resolve("ACRN-NEW"),
    );
    // Does not unmount, so nothing masks a re-entrant effect.
    const onEntered = vi.fn();

    render(() => <DesktopVaultEntry onEntered={onEntered} />);
    await waitFor(() => expect(onEntered).toHaveBeenCalled());
    // Let any further effect passes run before counting.
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(invoke.mock.calls.filter(([command]) => command === "create_local_vault")).toHaveLength(
      1,
    );
  });
});
