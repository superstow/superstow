/**
 * The unlock screen signs in again to check the passphrase, which mints a new
 * server session. The one the cookie carried before is revoked, unless another
 * tab of this browser sends it as its bearer: ending it there would fail that
 * tab's next request. A tab that follows the cookie moves with it, so it does
 * not count; counting it left the old session running with no tab to end it.
 */

import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { UnlockForm } from "@/components/auth/UnlockForm";
import type { AuthLoginResponse } from "@/lib/api/types";
import { beginSession, endSession } from "@/lib/session";
import { createTabChannel, type TabSignal } from "@/lib/session/other-tabs";
import { transport } from "@/lib/transport";
import type { Transport } from "@/lib/transport/types";
import {
  SEED_ACCOUNT_ID,
  SEED_KDF_PARAMS,
  SEED_PASSPHRASE,
  seed,
  store,
} from "../../../support/fake-transport";

let originalAuth: Transport["auth"];
const otherTabs: Array<() => Promise<void>> = [];

beforeEach(() => {
  seed();
  // The fake transport does not model sign-in; stand in for just this domain.
  originalAuth = transport.auth;
  (transport as { auth: Transport["auth"] }).auth = {
    ...originalAuth,
    loginParams: vi.fn().mockResolvedValue({ kdf_params: SEED_KDF_PARAMS }),
    login: vi.fn().mockResolvedValue({
      account: { account_id: SEED_ACCOUNT_ID },
      session: { session_id: "sess-002" },
      bearer_token: "sess-002-bearer",
    } as unknown as AuthLoginResponse),
  } as Transport["auth"];
});

afterEach(async () => {
  await Promise.all(otherTabs.splice(0).map((signOut) => signOut()));
  (transport as { auth: Transport["auth"] }).auth = originalAuth;
  endSession();
  vi.restoreAllMocks();
});

/** Another tab of this browser sending `sessionId`'s bearer; call the result to sign it out. */
function otherTabSignedIn(sessionId = "sess-001"): () => Promise<void> {
  let signOut!: () => void;
  const held = new Promise<void>((resolve) => {
    signOut = resolve;
  });
  const released = navigator.locks.request(
    `superstow-signed-in-${sessionId}`,
    { mode: "shared" },
    () => held,
  );
  const signOutAndWait = () => {
    signOut();
    return released;
  };
  otherTabs.push(signOutAndWait);
  return signOutAndWait;
}

/** Render the form and submit the passphrase, without waiting for the outcome. */
async function submit(): Promise<{ onUnlocked: ReturnType<typeof vi.fn> }> {
  const onUnlocked = vi.fn();
  render(() => <UnlockForm onUnlocked={onUnlocked} onNoSession={vi.fn()} onSignOut={vi.fn()} />);
  const field = await screen.findByLabelText("Passphrase");
  await waitFor(() => expect(field).toBeEnabled());
  fireEvent.input(field, { target: { value: SEED_PASSPHRASE } });
  fireEvent.submit(screen.getByRole("form", { name: "Unlock" }));
  return { onUnlocked };
}

async function unlock(): Promise<void> {
  const { onUnlocked } = await submit();
  await waitFor(() => expect(onUnlocked).toHaveBeenCalledOnce(), { timeout: 15_000 });
}

describe("UnlockForm", () => {
  it("revokes the session it replaces when no other tab is signed in", async () => {
    const revoke = vi.spyOn(transport.sessions, "revoke");
    await unlock();
    await waitFor(() => expect(revoke).toHaveBeenCalledWith("sess-001"));
    expect(store.sessions.has("sess-001")).toBe(false);
  });

  it("leaves the session alone while another tab sends it as its bearer", async () => {
    otherTabSignedIn("sess-001");
    const revoke = vi.spyOn(transport.sessions, "revoke");
    await unlock();
    expect(revoke).not.toHaveBeenCalled();
    expect(store.sessions.has("sess-001")).toBe(true);
  });

  it("revokes it while another tab is signed in on a session of its own", async () => {
    otherTabSignedIn("sess-009");
    const revoke = vi.spyOn(transport.sessions, "revoke");
    await unlock();
    await waitFor(() => expect(revoke).toHaveBeenCalledWith("sess-001"));
  });

  it("revokes again once the other tab has signed out", async () => {
    await otherTabSignedIn()();
    const revoke = vi.spyOn(transport.sessions, "revoke");
    await unlock();
    await waitFor(() => expect(revoke).toHaveBeenCalledWith("sess-001"));
  });

  it("does not count this tab's own sign-in as another tab's", async () => {
    // This tab was signed in, then its server session ended and it was sent
    // to the unlock screen without signing out.
    beginSession("sess-001-bearer", SEED_ACCOUNT_ID, "sess-001");
    const revoke = vi.spyOn(transport.sessions, "revoke");
    await unlock();
    await waitFor(() => expect(revoke).toHaveBeenCalledWith("sess-001"));
  });

  it("revokes the session a failed unlock minted when the unlock is retried", async () => {
    vi.spyOn(transport, "unlock").mockRejectedValueOnce(new Error("network"));
    const revoke = vi.spyOn(transport.sessions, "revoke");
    const seeded = store.sessions.get("sess-001");
    if (!seeded) throw new Error("the seed has no current session");
    const { onUnlocked } = await submit();
    await screen.findByRole("alert");
    expect(onUnlocked).not.toHaveBeenCalled();
    expect(revoke).toHaveBeenCalledWith("sess-001");
    // The first attempt signed in again before the key failed to open: the
    // cookie now carries the session it minted.
    store.sessions.set("sess-002", { ...seeded, session_id: "sess-002" });
    fireEvent.submit(screen.getByRole("form", { name: "Unlock" }));
    await waitFor(() => expect(onUnlocked).toHaveBeenCalledOnce(), { timeout: 15_000 });
    await waitFor(() => expect(revoke).toHaveBeenCalledWith("sess-002"));
    expect(store.sessions.has("sess-002")).toBe(false);
  });

  it("puts the cursor back in the field after a refused passphrase, ready to retype", async () => {
    vi.spyOn(transport, "unlock").mockRejectedValueOnce(new Error("network"));
    await submit();
    await screen.findByRole("alert");
    const field = screen.getByLabelText("Passphrase") as HTMLInputElement;
    expect(field).toHaveFocus();
    expect(field.selectionStart).toBe(0);
    expect(field.selectionEnd).toBe(SEED_PASSPHRASE.length);
  });

  /** Open or locked means the same in every tab: an unlock here opens a tab
   *  locked on this account, and one there opens this, without the passphrase. */
  it("tells the other tabs once unlocked", async () => {
    const otherTab = createTabChannel();
    onTestFinished(() => otherTab.close());
    const heard: TabSignal[] = [];
    otherTab.hear((signal) => heard.push(signal));
    await unlock();
    await waitFor(() => expect(heard).toEqual([{ kind: "unlocked", accountId: SEED_ACCOUNT_ID }]));
  });

  it.each([
    { name: "this account", accountId: SEED_ACCOUNT_ID, opens: true },
    { name: "another account", accountId: "ACRN-OTHER-0002", opens: false },
  ])("opens without the passphrase once another tab unlocks $name: $opens", async ({
    accountId,
    opens,
  }) => {
    const onUnlocked = vi.fn();
    // This tab locked: hearing the other tab's unlock is what reopens it.
    transport.lock();
    render(() => <UnlockForm onUnlocked={onUnlocked} onNoSession={vi.fn()} onSignOut={vi.fn()} />);
    await waitFor(() => expect(screen.getByLabelText("Passphrase")).toBeEnabled());
    // What the other tab's unlock left: the key kept on this device.
    store.kept = { accountId: SEED_ACCOUNT_ID, lastActive: Date.now() };
    const otherTab = createTabChannel();
    onTestFinished(() => otherTab.close());
    otherTab.tell({ kind: "unlocked", accountId });
    if (opens) await waitFor(() => expect(onUnlocked).toHaveBeenCalledOnce());
    else await new Promise((resolve) => setTimeout(resolve, 50));
    expect(transport.isUnlocked()).toBe(opens);
    expect(onUnlocked).toHaveBeenCalledTimes(opens ? 1 : 0);
  });

  it("goes to sign in once another tab signs out", async () => {
    const onNoSession = vi.fn();
    render(() => <UnlockForm onUnlocked={vi.fn()} onNoSession={onNoSession} onSignOut={vi.fn()} />);
    await waitFor(() => expect(screen.getByLabelText("Passphrase")).toBeEnabled());
    const otherTab = createTabChannel();
    onTestFinished(() => otherTab.close());
    otherTab.tell({ kind: "signed-out" });
    await waitFor(() => expect(onNoSession).toHaveBeenCalled());
  });

  it("says why the vault locked", async () => {
    render(() => (
      <UnlockForm reason="idle" onUnlocked={vi.fn()} onNoSession={vi.fn()} onSignOut={vi.fn()} />
    ));
    expect(await screen.findByText(/locked after your lock time passed/)).toBeInTheDocument();
  });
});
