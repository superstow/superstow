/**
 * Tests for the encapsulated client-id store.
 * Validates the spec requirements for client-id encapsulation.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { clientIdStore } from "@/lib/client-id";
import {
  type ClientIdStore,
  createClientIdStore,
  createTestClientIdStore,
  DefaultClientIdGenerator,
  DefaultClientIdStore,
  TestClientIdGenerator,
} from "@/lib/client-id/store";

describe("Client ID Store", () => {
  describe("ClientIdStore Interface", () => {
    it("should have the required methods", () => {
      const store = createTestClientIdStore();

      expect(store.clientId).toBeTypeOf("function");
      expect(store.get).toBeTypeOf("function");
      expect(store.reset).toBeTypeOf("function");
    });

    it("should provide observable clientId accessor", () => {
      const store = createTestClientIdStore();
      expect(store.clientId()).toBeTypeOf("string");
    });
  });

  describe("DefaultClientIdStore", () => {
    let store: ClientIdStore;
    let generator: TestClientIdGenerator;

    beforeEach(() => {
      generator = new TestClientIdGenerator();
      store = new DefaultClientIdStore(generator);
    });

    describe("Initial State", () => {
      it("should generate a client ID on creation", () => {
        const id = store.get();
        expect(id).toBeTypeOf("string");
        expect(id.length).toBeGreaterThan(0);
      });

      it("should have client ID accessor", () => {
        const id = store.clientId();
        expect(id).toBeTypeOf("string");
      });
    });

    describe("reset", () => {
      it("should generate a new client ID", () => {
        const id1 = store.get();
        store.reset();
        const id2 = store.get();

        expect(id1).not.toBe(id2);
      });

      it("should update the observable accessor", () => {
        const id1 = store.clientId();
        store.reset();
        const id2 = store.clientId();

        expect(id1).not.toBe(id2);
      });
    });
  });

  describe("Client ID Generators", () => {
    describe("DefaultClientIdGenerator", () => {
      it("should generate a UUID when crypto.randomUUID is available", () => {
        const generator = new DefaultClientIdGenerator();
        const id = generator.generate();

        expect(id).toBeTypeOf("string");
        expect(id.length).toBeGreaterThan(0);
      });

      it("should generate different IDs on each call", () => {
        const generator = new DefaultClientIdGenerator();
        const id1 = generator.generate();
        const id2 = generator.generate();

        expect(id1).not.toBe(id2);
      });
    });

    describe("TestClientIdGenerator", () => {
      it("should generate deterministic test IDs", () => {
        const generator = new TestClientIdGenerator();
        const id1 = generator.generate();
        const id2 = generator.generate();

        expect(id1).toBe("test-client-1");
        expect(id2).toBe("test-client-2");
      });

      it("should increment counter on each call", () => {
        const generator = new TestClientIdGenerator();

        for (let i = 1; i <= 5; i++) {
          const id = generator.generate();
          expect(id).toBe(`test-client-${i}`);
        }
      });

      it("should reset counter", () => {
        const generator = new TestClientIdGenerator();

        generator.generate();
        generator.generate();
        generator.reset();

        const id = generator.generate();
        expect(id).toBe("test-client-1");
      });
    });
  });

  describe("Factory Functions", () => {
    it("createClientIdStore should create isolated instances", () => {
      const store1 = createClientIdStore();
      const store2 = createClientIdStore();

      const id1 = store1.get();
      const id2 = store2.get();

      // With default generator, these should be different
      expect(id1).not.toBe(id2);
    });

    it("createClientIdStore should accept custom generator", () => {
      const generator = new TestClientIdGenerator();
      const store = createClientIdStore(generator);

      const id = store.get();
      expect(id).toBe("test-client-1");
    });

    it("createTestClientIdStore should create store with test generator", () => {
      const store = createTestClientIdStore();

      const id = store.get();
      expect(id).toBe("test-client-1");

      store.reset();
      const id2 = store.get();
      expect(id2).toBe("test-client-2");
    });
  });

  describe("Isolated State for Testing", () => {
    it("should allow creating multiple isolated stores", () => {
      const store1 = createTestClientIdStore();
      const store2 = createTestClientIdStore();

      const id1a = store1.get();
      const id2a = store2.get();

      store1.reset();
      const id1b = store1.get();

      expect(id1a).not.toBe(id1b);
      expect(id2a).toBe("test-client-1"); // store2 uses separate generator
    });

    it("should allow resetting client ID between tests", () => {
      const generator = new TestClientIdGenerator();
      const store = new DefaultClientIdStore(generator);

      const id1 = store.get();
      expect(id1).toBe("test-client-1");

      store.reset();
      const id2 = store.get();
      expect(id2).toBe("test-client-2");

      store.reset();
      const id3 = store.get();
      expect(id3).toBe("test-client-3");
    });
  });

  describe("Singleton Instance", () => {
    it("should have a singleton clientIdStore", async () => {
      // Import the singleton
      const module = await import("@/lib/client-id/store");
      const store = module.clientIdStore;

      expect(store).toBeInstanceOf(DefaultClientIdStore);
      expect(store.get()).toBeTypeOf("string");
    });
  });
});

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
