/**
 * The app's side of a notification tap: the worker asks an open window to
 * show a page, and the app routes there without a page load.
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { listenForNotificationTaps, OPEN_MESSAGE } from "@/lib/push/notification-taps";

const worker = new EventTarget();

/** Every page the worker sends a tap to, read from the worker itself: one the
 *  app does not answer is loaded instead, which locks the app. */
const sw = readFileSync(resolve(process.cwd(), "public/sw.js"), "utf8");
const table = /NOTIFICATION_PATHS = \{([^}]*)\}/.exec(sw)?.[1] ?? "";
const pages = [...table.matchAll(/"(\/[^"]*)"/g)].map(([, path]) => path as string);

function ask(path: string) {
  const channel = new MessageChannel();
  const answered = new Promise<unknown>((resolve) => {
    channel.port1.onmessage = (e) => resolve(e.data);
  });
  worker.dispatchEvent(
    new MessageEvent("message", { data: { type: OPEN_MESSAGE, path }, ports: [channel.port2] }),
  );
  return { answered, close: () => channel.port1.close() };
}

afterEach(() => Reflect.deleteProperty(navigator, "serviceWorker"));

describe("listenForNotificationTaps", () => {
  it("knows the worker's pages", () => expect(pages).toContain("/reviewing"));

  it.each(pages)("opens %s in the app and answers the worker", async (page) => {
    Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: worker });
    const open = vi.fn();
    const stop = listenForNotificationTaps(open);
    const { answered } = ask(page);
    expect(open).toHaveBeenCalledWith(page);
    expect(await answered).toBe("opened");
    stop();
  });

  it("opens nothing outside the pages a notification leads to", () => {
    Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: worker });
    const open = vi.fn();
    const stop = listenForNotificationTaps(open);
    for (const path of ["https://evil.example/", "/notes/n1", "//evil.example"]) {
      ask(path).close();
    }
    expect(open).not.toHaveBeenCalled();
    stop();
  });
});
