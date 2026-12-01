/**
 * The tab's client id: the same on every read until sign-out resets it, and
 * kept in memory only, so a reload starts with a new one.
 */

import { describe, expect, it, vi } from "vitest";
import { clientIdStore } from "@/lib/client-id";

describe("the tab's client id", () => {
  it("stays the same on every read until it is reset", () => {
    const id = clientIdStore.get();
    expect(id.length).toBeGreaterThan(0);
    expect(clientIdStore.get()).toBe(id);
  });

  it("changes on reset, and keeps the new one", () => {
    const before = clientIdStore.get();
    clientIdStore.reset();
    const after = clientIdStore.get();
    expect(after).not.toBe(before);
    expect(clientIdStore.get()).toBe(after);
  });

  it("is a fresh one after a reload: it is kept in memory only", async () => {
    const before = clientIdStore.get();
    for (const storage of [localStorage, sessionStorage]) {
      for (let i = 0; i < storage.length; i++) {
        const key = storage.key(i);
        expect(key).not.toContain(before);
        expect(storage.getItem(key ?? "")).not.toContain(before);
      }
    }
    vi.resetModules();
    const reloaded = await import("@/lib/client-id");
    expect(reloaded.clientIdStore.get()).not.toBe(before);
  });
});
