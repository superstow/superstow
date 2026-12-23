/**
 * Sign out from inside the app: it ends the server session (the cookie would
 * otherwise keep authorising requests on this browser), drops the key, and
 * leaves for the site home.
 */

import { fireEvent, screen, waitFor } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SignOutCard } from "@/components/account/SignOutCard";
import { SITE_HOME } from "@/lib/routes";
import { transport } from "@/lib/transport";
import type { Transport } from "@/lib/transport/types";
import { renderRouted } from "../../../support/router";
import { unlockForTest } from "../../../support/unlock";

let originalAuth: Transport["auth"];
const signOut = vi.fn();

beforeEach(async () => {
  await unlockForTest();
  originalAuth = transport.auth;
  (transport as { auth: Transport["auth"] }).auth = {
    ...originalAuth,
    signOut,
  } as Transport["auth"];
  signOut.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  (transport as { auth: Transport["auth"] }).auth = originalAuth;
});

describe("SignOutCard", () => {
  it("ends the server session, locks, and goes to the site home", async () => {
    const { history } = renderRouted(SignOutCard, "/settings");
    fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
    await waitFor(() => expect(history.get()).toBe(SITE_HOME));
    expect(signOut).toHaveBeenCalledOnce();
    expect(transport.isUnlocked()).toBe(false);
  });
});
