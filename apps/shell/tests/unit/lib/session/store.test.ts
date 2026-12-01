/**
 * The tab's session: the bearer never reaches browser storage, a reload starts
 * signed out, and sign-out clears it.
 */

import { createEffect, createRoot } from "solid-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sessionStore } from "@/lib/session";

/** Every value this tab keeps in browser storage and cookies, as one string. */
function everythingStored(): string {
  const kept: string[] = [document.cookie];
  for (const storage of [localStorage, sessionStorage]) {
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      if (key !== null) kept.push(key, storage.getItem(key) ?? "");
    }
  }
  return kept.join("\n");
}

describe("the session", () => {
  afterEach(() => {
    sessionStore.signOut();
  });

  it("never writes the bearer to browser storage or a cookie", () => {
    sessionStore.signIn("bearer-never-stored", "account-never-stored");
    expect(sessionStore.getBearer()).toBe("bearer-never-stored");
    expect(everythingStored()).not.toContain("bearer-never-stored");
  });

  it("starts signed out after a reload", async () => {
    sessionStore.signIn("bearer-before-reload", "account-before-reload");
    vi.resetModules();
    const reloaded = await import("@/lib/session");
    expect(reloaded.sessionStore.getBearer()).toBeNull();
    expect(reloaded.sessionStore.accountId()).toBeNull();
    expect(reloaded.sessionStore.getStatus()).toBe("anonymous");
  });

  it("clears the bearer and the account on sign-out", () => {
    sessionStore.signIn("bearer-a", "account-a");
    expect(sessionStore.getStatus()).toBe("authenticated");
    expect(sessionStore.accountId()).toBe("account-a");
    sessionStore.signOut();
    expect(sessionStore.getBearer()).toBeNull();
    expect(sessionStore.accountId()).toBeNull();
    expect(sessionStore.getStatus()).toBe("anonymous");
  });

  it("tells a reactive reader when the account changes", () => {
    const seen: Array<string | null> = [];
    const dispose = createRoot((dispose) => {
      createEffect(() => seen.push(sessionStore.accountId()));
      return dispose;
    });
    sessionStore.signIn("bearer-a", "account-a");
    sessionStore.signOut();
    dispose();
    expect(seen).toEqual([null, "account-a", null]);
  });
});
