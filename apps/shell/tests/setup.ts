import "@testing-library/jest-dom/vitest";
import { cleanup, configure } from "@solidjs/testing-library";
import { afterEach, beforeEach } from "vitest";
import { transport } from "@/lib/transport";
import { setDeviceBackendFactory } from "@/lib/transport/device-record";
import { createMemoryKv } from "@/lib/transport/idb-kv";
import { seed } from "./support/fake-transport";
import { installLockQueue } from "./support/web-locks";

// findBy* and waitFor give up after one second by default, which a busy
// machine can take just to mount a page (the landing's five demos did, at
// load average 90). As with testTimeout in vitest.config.ts, the limit is
// there to catch a hang, not to measure speed. vi.waitFor is vitest's own and
// keeps its one-second default.
configure({ asyncUtilTimeout: 10_000 });

// Only where the environment has none. A new queue per test, so a request a
// test leaves hanging cannot hold the lock for the next one.
if (typeof navigator !== "undefined" && !("locks" in navigator)) {
  installLockQueue();
  beforeEach(installLockQueue);
}

// The app shows every toast in one stack at its root. Mount it once here, as
// the app does, so a component a test renders alone still shows its toasts. A
// toast outlives the component that pushed it, as in the app, so each test's
// toasts are dropped after it, as a session's are when it ends. Loaded
// only where there is a DOM: the stack's module registers Solid's click
// delegation on `window` as it loads (a node-environment suite fails to import
// it statically), and rendering it needs a document.
if (typeof document !== "undefined") {
  const { createComponent, render } = await import("solid-js/web");
  const { ToastHost, dropSessionToasts } = await import("@/components/primitives/Toast");
  render(() => createComponent(ToastHost, {}), document.createElement("div"));
  afterEach(dropSessionToasts);
}

// Each transport a test makes is a device of its own, with its own record. A test of
// a reload or a second tab hands two transports one store. The shipped code never
// falls back to memory: where there is no store it refuses shared writes. The real
// IndexedDB code runs in `device-record-store.test.ts`, on fake-indexeddb.
setDeviceBackendFactory(() => createMemoryKv());

// The component suites run over the in-memory fake transport, seeded fresh.
// Suites that need arranged state re-seed or poke the store in beforeEach.
seed();

// Deterministic localStorage for the test environment. Node 24 ships an
// experimental `globalThis.localStorage` that is undefined unless
// `--localstorage-file` is passed; under vitest's worker pool it can
// shadow jsdom's localStorage and leave it `undefined` for some test
// files (intermittent — depends on file/worker scheduling). Installing an
// in-memory Storage unconditionally removes that dependency so
// localStorage-backed modules (theme prefs, note defaults) are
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
  // Never leak the vault state or a draft store across tests: each test starts
  // from the seeded world regardless of what its suite did.
  seed();
  transport.lock();
});
