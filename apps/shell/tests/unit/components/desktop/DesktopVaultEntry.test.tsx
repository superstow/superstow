/**
 * The desktop way in, and the lockout it used to cause.
 *
 * The bug these exist for: a frictionless vault's secret is generated and shown
 * to nobody, so when the idle timer locked it, this screen asked for a
 * passphrase that did not exist. There was no way back in short of restarting
 * the app — on the default path, for every user.
 *
 * Runs against the fake engine over the real `invoke` wrapper, like the rest
 * of the suite; the store arranges each vault state. A recording wrapper sits
 * in front of the fake so the assertions can count commands the way the old
 * hand-rolled stubs did.
 */

import { render, waitFor } from "@solidjs/testing-library";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DesktopVaultEntry } from "@/components/desktop/DesktopVaultEntry";
import { sessionStore } from "@/lib/session";
import { setUnlocked } from "@/lib/transport/ipc-call";
import { install, reset, seed, store } from "../../../support/fake-engine";

type Invoke = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;

/** Command calls since the last reset, in order. */
let calls: Array<[string, unknown]> = [];

// Install the recording wrapper ONCE: re-wrapping per test would nest wrappers
// (each layer pushing its own entry) and multiply every count by the number of
// tests that ran before.
{
  install();
  const internals = (window as unknown as { __TAURI_INTERNALS__: { invoke: Invoke } })
    .__TAURI_INTERNALS__;
  const inner = internals.invoke;
  internals.invoke = (cmd, args) => {
    calls.push([cmd, args]);
    return inner(cmd, args);
  };
}

/** A frictionless (keychain) vault that exists and is closed — what an idle
 *  lock leaves behind. */
function lockedKeychainVault(): void {
  seed();
  store.passphrase = null;
  store.unlocked = false;
  store.keychain = "available";
}

beforeEach(() => {
  calls = [];
  install();
  sessionStore.signOut();
  setUnlocked(false);
});

describe("a locked keychain vault", () => {
  it("offers to re-open rather than asking for a passphrase nobody has", async () => {
    lockedKeychainVault();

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
    lockedKeychainVault();

    const { findByTestId } = render(() => <DesktopVaultEntry onEntered={vi.fn()} />);
    const note = await findByTestId("agents-keep-access");
    expect(note.textContent).toMatch(/agents.*keep their own access/i);
    expect(note.textContent).toMatch(/revoke/i);
  });

  it("does not re-open until asked, so the lock is visible", async () => {
    lockedKeychainVault();
    const onEntered = vi.fn();

    const { findByRole } = render(() => <DesktopVaultEntry onEntered={onEntered} />);
    await findByRole("button", { name: "Unlock" });

    // Re-opening on render would mean the lock never visibly happened.
    expect(calls).not.toContainEqual(["try_keychain_unlock", expect.anything()]);
    expect(onEntered).not.toHaveBeenCalled();
  });

  it("opens from the keyring on one click", async () => {
    lockedKeychainVault();
    const onEntered = vi.fn();

    const { findByRole } = render(() => <DesktopVaultEntry onEntered={onEntered} />);
    await userEvent.click(await findByRole("button", { name: "Unlock" }));

    await waitFor(() => expect(onEntered).toHaveBeenCalled());
  });

  it("falls through to the passphrase form when the keyring holds nothing", async () => {
    lockedKeychainVault();
    store.keychain = "empty";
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
    lockedKeychainVault();
    store.keychain = "error";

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
  /** Reach the set-passphrase form: creation is refused for want of a keyring. */
  async function reachTheForm() {
    reset();
    store.vaultExists = false;
    store.keyringBackend = "absent";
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
    calls = [];

    await userEvent.type(await findByLabelText("Confirm passphrase"), "{Enter}");

    // The whole point: a mismatched pair must never reach signup, because the
    // vault it creates could only be opened by the typo.
    expect(calls).not.toContainEqual(["signup", expect.anything()]);
  });

  it("refuses a passphrase too weak to be the only key", async () => {
    const { findByLabelText } = await reachTheForm();
    await userEvent.type(await findByLabelText("Passphrase"), "password1234");
    await userEvent.type(await findByLabelText("Confirm passphrase"), "password1234");
    calls = [];

    await userEvent.type(await findByLabelText("Confirm passphrase"), "{Enter}");

    expect(calls).not.toContainEqual(["signup", expect.anything()]);
  });

  it("creates the vault once the pair matches and is strong enough", async () => {
    const { findByLabelText } = await reachTheForm();
    const strong = "trombone haddock village 41";
    await userEvent.type(await findByLabelText("Passphrase"), strong);
    await userEvent.type(await findByLabelText("Confirm passphrase"), strong);
    calls = [];

    await userEvent.type(await findByLabelText("Confirm passphrase"), "{Enter}");

    await waitFor(() => expect(calls).toContainEqual(["signup", { passphrase: strong }]));
  });
});

describe("a first run", () => {
  function freshMachine(): void {
    reset();
    store.vaultExists = false;
  }

  it("creates the vault with nothing asked of the user", async () => {
    freshMachine();
    const onEntered = vi.fn();

    render(() => <DesktopVaultEntry onEntered={onEntered} />);

    await waitFor(() => expect(onEntered).toHaveBeenCalled());
    expect(calls).toContainEqual(["create_local_vault", {}]);
  });

  /**
   * Regression: the creation effect used to gate on `busy()` while also setting
   * it, so every completed attempt re-triggered the effect — the probe still
   * reported no account — and it created vaults in a loop until the component
   * unmounted. Navigation happened to unmount fast enough to hide it in the
   * running app; under test it simply ran until the worker died.
   */
  it("creates exactly one vault, not one per effect pass", async () => {
    freshMachine();
    // Does not unmount, so nothing masks a re-entrant effect.
    const onEntered = vi.fn();

    render(() => <DesktopVaultEntry onEntered={onEntered} />);
    await waitFor(() => expect(onEntered).toHaveBeenCalled());
    // Let any further effect passes run before counting.
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(calls.filter(([command]) => command === "create_local_vault")).toHaveLength(1);
  });
});
