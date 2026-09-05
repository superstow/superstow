import "@testing-library/jest-dom/vitest";
import { cleanup } from "@solidjs/testing-library";
import { afterEach } from "vitest";
import { transport } from "@/lib/transport";
import { setDraftBackend } from "@/lib/transport/drafts-store";
import { install } from "./support/fake-engine";

// The whole suite runs over the fake engine: every `invoke` a component or
// transport makes is answered with the fake store's semantics, seeded fresh.
// Suites that need arranged state re-seed or poke the store in beforeEach.
install();

// Deterministic localStorage for the test environment. Node 24 ships an
// experimental `globalThis.localStorage` that is undefined unless
// `--localstorage-file` is passed; under vitest's worker pool it can
// shadow jsdom's localStorage and leave it `undefined` for some test
// files (intermittent — depends on file/worker scheduling). Installing an
// in-memory Storage unconditionally removes that dependency so
// localStorage-backed modules (theme prefs, composer defaults) are
// reliably testable. Semantics match jsdom's: a per-file store with no
// auto-clear between tests (suites that need isolation reset their own keys).
{
  const store = new Map<string, string>();
  const memoryStorage: Storage = {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.has(key) ? (store.get(key) as string) : null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };
  try {
    Object.defineProperty(globalThis, "localStorage", {
      value: memoryStorage,
      configurable: true,
      writable: true,
    });
  } catch {
    // If the global is locked down, fall back to a best-effort assignment.
    (globalThis as { localStorage?: Storage }).localStorage = memoryStorage;
  }
}

// jsdom doesn't implement layout APIs; ProseMirror's scroll-to-selection
// and DOM-observer paths reach for them. Stub conservatively.
if (typeof Range !== "undefined") {
  if (!("getClientRects" in Range.prototype) || !Range.prototype.getClientRects) {
    Range.prototype.getClientRects = () =>
      ({
        length: 0,
        item: () => null,
        [Symbol.iterator]: function* () {},
      }) as unknown as DOMRectList;
  }
  if (!("getBoundingClientRect" in Range.prototype) || !Range.prototype.getBoundingClientRect) {
    Range.prototype.getBoundingClientRect = () =>
      ({
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        width: 0,
        height: 0,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect;
  }
}
if (typeof Element !== "undefined") {
  Element.prototype.scrollIntoView = () => {};
}

afterEach(() => {
  cleanup();
  // Never leak the vault state or a draft store across tests. Reinstall first:
  // a suite may legitimately uninstall the fake (or stub over it), and lock
  // still needs `invoke` to answer. Reinstalling also reseeds the store, so
  // each test starts from the seeded world regardless of what its suite did.
  install();
  transport.lock();
  setDraftBackend(null);
});
