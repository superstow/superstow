/**
 * Signing out on the web ends the session the HttpOnly cookie carries as well
 * as this tab's own. The cookie can carry another tab's session (each tab
 * keeps its own), and revoking only the one this tab's bearer names left that
 * one live: anyone opening the app afterwards reached the unlock screen.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { beginSession, sessionStore, signOutOfServer } from "@/lib/session";
import { transport } from "@/lib/transport";
import type { Transport } from "@/lib/transport/types";
import { seed } from "../../../support/fake-transport";

let originalAuth: Transport["auth"];
const signOut = vi.fn<(bearer: string | null) => Promise<void>>();

beforeEach(() => {
  seed();
  // The fake transport does not model sign-in; stand in for just this domain.
  originalAuth = transport.auth;
  (transport as { auth: Transport["auth"] }).auth = {
    ...originalAuth,
    signOut,
  } as Transport["auth"];
  signOut.mockReset();
  beginSession("bearer-a", "account-a");
});

afterEach(() => {
  (transport as { auth: Transport["auth"] }).auth = originalAuth;
  sessionStore.signOut();
  vi.restoreAllMocks();
});

describe("signOutOfServer", () => {
  it("asks the server to end both the bearer's and the cookie's session", async () => {
    signOut.mockResolvedValue(undefined);
    const revoke = vi.spyOn(transport.sessions, "revoke");
    await signOutOfServer();
    // Sent after the tab's state was dropped, and still naming its session.
    expect(signOut).toHaveBeenCalledExactlyOnceWith("bearer-a");
    expect(revoke).not.toHaveBeenCalled();
    expect(sessionStore.getBearer()).toBeNull();
  });

  /** The tab may close the moment it has gone home: the sign-out is sent at
   *  once, not after removing notifications, which can take seconds. */
  it("asks the server to end the session without waiting on notifications", async () => {
    signOut.mockResolvedValue(undefined);
    vi.spyOn(transport.push, "remove").mockImplementation(() => new Promise(() => undefined));
    void signOutOfServer();
    await Promise.resolve();
    expect(signOut).toHaveBeenCalledExactlyOnceWith("bearer-a");
  });

  it("still drops local state when the server cannot be reached", async () => {
    signOut.mockRejectedValue(new TypeError("Failed to fetch"));
    await signOutOfServer();
    expect(signOut).toHaveBeenCalledTimes(1);
    expect(sessionStore.getBearer()).toBeNull();
  });
});
