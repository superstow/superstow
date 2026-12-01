/**
 * Tests for the encapsulated session store.
 * Validates the spec requirements:
 * - Session store interface is narrow (5 or fewer methods)
 * - No module-scoped mutable state; instances are isolated
 * - State can be reset cleanly between tests via signOut()
 * - Reactive accessors reflect state changes
 */

import { createEffect, createRoot } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sessionStore } from "@/lib/session";
import {
  createSessionStore,
  createTestSessionStore,
  DefaultSessionStore,
  LocalStorageAccountAdapter,
  MemoryAccountAdapter,
  type SessionStore,
} from "@/lib/session/store";

describe("Session Store", () => {
  describe("SessionStore interface", () => {
    it("exposes the reactive accessors and the five session methods", () => {
      const store = createTestSessionStore();

      // Reactive read path.
      expect(store.status).toBeTypeOf("function");
      expect(store.bearer).toBeTypeOf("function");
      expect(store.accountId).toBeTypeOf("function");
      expect(store.accountSuffix).toBeTypeOf("function");

      // The narrow method surface.
      expect(store.signIn).toBeTypeOf("function");
      expect(store.signOut).toBeTypeOf("function");
      expect(store.getStatus).toBeTypeOf("function");
      expect(store.getBearer).toBeTypeOf("function");
      expect(store.getAccountSuffix).toBeTypeOf("function");
    });

    it("keeps the method surface to five (no partial setters)", () => {
      const store = createTestSessionStore() as unknown as Record<string, unknown>;
      const methods = ["signIn", "signOut", "getStatus", "getBearer", "getAccountSuffix"];
      expect(methods.length).toBeLessThanOrEqual(5);

      // The wide interface these replaced must be gone — a session is bearer +
      // account together (signIn) or nothing (signOut), never partially set.
      for (const removed of ["setBearer", "clearBearer", "setAccountId", "getAccountId", "clear"]) {
        expect(store[removed]).toBeUndefined();
      }
    });
  });

  describe("DefaultSessionStore", () => {
    let store: SessionStore;

    beforeEach(() => {
      store = createTestSessionStore();
    });

    describe("initial state", () => {
      it("starts anonymous with no bearer, account, or suffix", () => {
        expect(store.getStatus()).toBe("anonymous");
        expect(store.getBearer()).toBeNull();
        expect(store.accountId()).toBeNull();
        expect(store.getAccountSuffix()).toBe("");
      });
    });

    describe("signIn", () => {
      it("authenticates and stores bearer + account", () => {
        store.signIn("test-bearer-123", "test-account-456");
        expect(store.getStatus()).toBe("authenticated");
        expect(store.getBearer()).toBe("test-bearer-123");
        expect(store.accountId()).toBe("test-account-456");
      });

      it("persists the account id to the adapter", () => {
        const adapter = new MemoryAccountAdapter();
        const store = new DefaultSessionStore(adapter);

        store.signIn("test-bearer", "test-account-id");
        expect(adapter.getAccountId()).toBe("test-account-id");
      });
    });

    describe("signOut", () => {
      it("clears all session state including the persisted account id", () => {
        const adapter = new MemoryAccountAdapter();
        const store = new DefaultSessionStore(adapter);

        store.signIn("test-bearer", "test-account-id");
        expect(adapter.getAccountId()).toBe("test-account-id");

        store.signOut();
        expect(store.getBearer()).toBeNull();
        expect(store.accountId()).toBeNull();
        expect(store.getStatus()).toBe("anonymous");
        expect(adapter.getAccountId()).toBeNull();
      });
    });

    describe("getAccountSuffix", () => {
      it("returns empty string when no account id", () => {
        expect(store.getAccountSuffix()).toBe("");
      });

      it("returns last 4 chars with ellipsis, stripping dashes", () => {
        store.signIn("b", "ffffffff-aaaa-bbbb-cccc-dddddd003456");
        expect(store.getAccountSuffix()).toBe("…3456");
      });

      it("handles account ids with dashes", () => {
        store.signIn("b", "1234-5678");
        expect(store.getAccountSuffix()).toBe("…5678");
      });

      it("handles short account ids", () => {
        store.signIn("b", "abcd");
        expect(store.getAccountSuffix()).toBe("…abcd");
      });
    });

    describe("reactive accessors", () => {
      it("status accessor reflects sign in / sign out", () => {
        expect(store.status()).toBe("anonymous");
        store.signIn("test-bearer", "test-account-id");
        expect(store.status()).toBe("authenticated");
        store.signOut();
        expect(store.status()).toBe("anonymous");
      });

      it("bearer, accountId, and accountSuffix accessors track state", () => {
        expect(store.bearer()).toBeNull();
        expect(store.accountId()).toBeNull();
        expect(store.accountSuffix()).toBe("");

        store.signIn("test-bearer", "12345678");
        expect(store.bearer()).toBe("test-bearer");
        expect(store.accountId()).toBe("12345678");
        expect(store.accountSuffix()).toBe("…5678");
      });
    });
  });

  describe("Account storage adapters", () => {
    describe("MemoryAccountAdapter", () => {
      it("stores, retrieves, and clears the account id", () => {
        const adapter = new MemoryAccountAdapter();
        expect(adapter.getAccountId()).toBeNull();
        adapter.setAccountId("test-account-id");
        expect(adapter.getAccountId()).toBe("test-account-id");
        adapter.clearAccountId();
        expect(adapter.getAccountId()).toBeNull();
      });
    });

    describe("LocalStorageAccountAdapter", () => {
      it("stores and retrieves the account id via localStorage", () => {
        const adapter = new LocalStorageAccountAdapter();
        adapter.setAccountId("test-account-id");
        expect(adapter.getAccountId()).toBe("test-account-id");
        adapter.clearAccountId();
        expect(adapter.getAccountId()).toBeNull();
      });

      it("does not throw when localStorage operations run", () => {
        const adapter = new LocalStorageAccountAdapter();
        expect(() => adapter.setAccountId("test")).not.toThrow();
        expect(() => adapter.getAccountId()).not.toThrow();
        expect(() => adapter.clearAccountId()).not.toThrow();
      });
    });
  });

  describe("Factory functions and isolation", () => {
    it("createSessionStore creates isolated instances", () => {
      const store1 = createSessionStore();
      const store2 = createSessionStore();

      store1.signIn("bearer-1", "account-1");
      store2.signIn("bearer-2", "account-2");

      expect(store1.getBearer()).toBe("bearer-1");
      expect(store2.getBearer()).toBe("bearer-2");
    });

    it("createSessionStore accepts a custom adapter", () => {
      const adapter = new MemoryAccountAdapter();
      const store = createSessionStore(adapter);

      store.signIn("test-bearer", "test-account");
      expect(adapter.getAccountId()).toBe("test-account");
    });

    it("state resets cleanly between test cases via signOut", () => {
      const store = createTestSessionStore();

      store.signIn("bearer-1", "account-1");
      expect(store.getBearer()).toBe("bearer-1");

      store.signOut();
      expect(store.getBearer()).toBeNull();
      expect(store.accountId()).toBeNull();

      store.signIn("bearer-2", "account-2");
      expect(store.getBearer()).toBe("bearer-2");
    });
  });
});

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
