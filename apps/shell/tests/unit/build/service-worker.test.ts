/**
 * The service worker is stamped with its build, so a deploy installs a new
 * worker (and clears the old cache), and a rebuild with nothing new does not.
 * It also shows push notifications, and sends a tap only to the app's own
 * pages.
 */

import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BUILD_ID_PLACEHOLDER,
  buildIdFor,
  stampServiceWorker,
  stampWorker,
} from "../../../build/service-worker";

const bytes = (s: string) => new TextEncoder().encode(s);

describe("buildIdFor", () => {
  it("is the same for the same output, in any order", () => {
    const a = { path: "index.html", bytes: bytes("<html>") };
    const b = { path: "_build/assets/client-1.css", bytes: bytes("body{}") };
    expect(buildIdFor([a, b])).toBe(buildIdFor([b, a]));
  });

  it("changes when a file's contents or name change", () => {
    const base = buildIdFor([{ path: "a.css", bytes: bytes("x") }]);
    expect(buildIdFor([{ path: "a.css", bytes: bytes("y") }])).not.toBe(base);
    expect(buildIdFor([{ path: "b.css", bytes: bytes("x") }])).not.toBe(base);
  });

  it("does not let a path run into its contents", () => {
    expect(buildIdFor([{ path: "ab", bytes: bytes("c") }])).not.toBe(
      buildIdFor([{ path: "a", bytes: bytes("bc") }]),
    );
  });
});

describe("stampWorker", () => {
  it("fills in the id", () => {
    expect(stampWorker(`const CACHE = "shell-${BUILD_ID_PLACEHOLDER}";`, "abc")).toBe(
      'const CACHE = "shell-abc";',
    );
  });

  it("refuses a worker with nothing to stamp", () => {
    expect(() => stampWorker('const CACHE = "shell-v1";', "abc")).toThrow(/no __SUPERSTOW/);
  });

  it("the shipped worker has the placeholder", async () => {
    const source = await readFile(join(__dirname, "../../../public/sw.js"), "utf8");
    expect(() => stampWorker(source, "abc")).not.toThrow();
  });
});

describe("stampServiceWorker", () => {
  let dir = "";
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  async function output(css: string) {
    dir = await mkdtemp(join(tmpdir(), "sw-stamp-"));
    await mkdir(join(dir, "_build/assets"), { recursive: true });
    await writeFile(join(dir, "_build/assets/client.css"), css);
    await writeFile(join(dir, "index.html"), "<html>");
    await writeFile(join(dir, "sw.js"), `const CACHE = "shell-${BUILD_ID_PLACEHOLDER}";`);
    // What the build's compression step leaves behind.
    await writeFile(join(dir, "sw.js.gz"), "unstamped");
    await writeFile(join(dir, "sw.js.br"), "unstamped");
    const id = await stampServiceWorker(dir);
    const worker = await readFile(join(dir, "sw.js"), "utf8");
    const leftovers = await readdir(dir);
    await rm(dir, { recursive: true, force: true });
    dir = "";
    return { id, worker, leftovers };
  }

  it("writes the id into sw.js, and a changed asset gives a new one", async () => {
    const first = await output("body{}");
    expect(first.worker).toBe(`const CACHE = "shell-${first.id}";`);
    // No unstamped compressed copy is left for the server to prefer.
    expect(first.leftovers).not.toContain("sw.js.gz");
    expect(first.leftovers).not.toContain("sw.js.br");
    expect((await output("body{}")).id).toBe(first.id);
    expect((await output("body{color:red}")).id).not.toBe(first.id);
  });
});

/** The shipped worker, run against a stand-in for its global scope. */
async function loadWorker(windows: Array<{ url: string }> = []) {
  const source = await readFile(join(__dirname, "../../../public/sw.js"), "utf8");
  const handlers = new Map<string, (event: unknown) => void>();
  const showNotification = vi.fn(async () => undefined);
  const opened = windows.map((w) => ({
    url: w.url,
    focus: vi.fn(async () => undefined),
    navigate: vi.fn(async () => undefined),
  }));
  const scope = {
    location: new URL("https://superstow.test/"),
    registration: { showNotification },
    clients: {
      matchAll: vi.fn(async () => opened),
      openWindow: vi.fn(async () => undefined),
      claim: vi.fn(),
    },
    addEventListener: (type: string, fn: (event: unknown) => void) => handlers.set(type, fn),
    skipWaiting: vi.fn(),
  };
  new Function("self", source)(scope);
  const dispatch = async (type: string, event: object) => {
    const waits: Array<Promise<unknown>> = [];
    handlers.get(type)?.({ ...event, waitUntil: (p: Promise<unknown>) => waits.push(p) });
    await Promise.all(waits);
  };
  return { dispatch, showNotification, clients: scope.clients, opened };
}

const pushOf = (payload: unknown) => ({
  data: {
    json: () => (typeof payload === "string" ? JSON.parse(payload) : payload),
  },
});

describe("the worker's notifications", () => {
  it("shows each push as the server worded it, one per tag", async () => {
    const worker = await loadWorker();
    await worker.dispatch(
      "push",
      pushOf({
        web_push: 8030,
        notification: {
          title: "5 proposals from dev-vps",
          body: "Waiting for your review.",
          navigate: "https://superstow.test/reviewing",
          tag: "waiting-pair_a",
          silent: false,
        },
        superstow: { kind: "waiting", renotify: true },
      }),
    );
    expect(worker.showNotification).toHaveBeenCalledWith(
      "5 proposals from dev-vps",
      expect.objectContaining({
        body: "Waiting for your review.",
        tag: "waiting-pair_a",
        renotify: true,
        data: { kind: "waiting" },
      }),
    );
  });

  it.each([
    { what: "no payload", event: { data: null } },
    { what: "a payload that is not JSON", event: pushOf("not json") },
    { what: "a payload without a title", event: pushOf({ notification: {} }) },
  ])("still shows a notification for $what", async ({ event }) => {
    const worker = await loadWorker();
    await worker.dispatch("push", event);
    expect(worker.showNotification).toHaveBeenCalledTimes(1);
    const [, options] = worker.showNotification.mock.calls[0] as unknown as [string, object];
    expect(options).not.toHaveProperty("renotify");
  });

  it.each([
    { kind: "waiting", path: "/reviewing" },
    { kind: "landed", path: "/reviewing/history" },
    { kind: "test", path: "/settings#preferences" },
    { kind: "https://evil.example/", path: "/reviewing" },
    { kind: undefined, path: "/reviewing" },
  ])("sends a tap on a $kind notification to $path, and nowhere else", async ({ kind, path }) => {
    const worker = await loadWorker();
    const close = vi.fn();
    await worker.dispatch("notificationclick", {
      notification: { close, data: { kind, navigate: "https://evil.example/" } },
    });
    expect(close).toHaveBeenCalled();
    expect(worker.clients.openWindow).toHaveBeenCalledWith(`https://superstow.test${path}`);
  });

  it("moves an open Superstow window to the page rather than opening another", async () => {
    const worker = await loadWorker([
      { url: "https://elsewhere.example/" },
      { url: "https://superstow.test/notes/n1" },
    ]);
    await worker.dispatch("notificationclick", {
      notification: { close: vi.fn(), data: { kind: "landed" } },
    });
    const [other, app] = worker.opened;
    expect(app?.focus).toHaveBeenCalled();
    expect(app?.navigate).toHaveBeenCalledWith("https://superstow.test/reviewing/history");
    expect(other?.navigate).not.toHaveBeenCalled();
    expect(worker.clients.openWindow).not.toHaveBeenCalled();
  });
});
