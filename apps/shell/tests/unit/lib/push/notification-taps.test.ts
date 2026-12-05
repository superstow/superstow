/**
 * The app's side of a notification tap: the worker asks an open window to
 * show a page, and the app routes there without a page load.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { listenForNotificationTaps, OPEN_MESSAGE } from "@/lib/push/notification-taps";

const worker = new EventTarget();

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
  it("opens a notification's page in the app and answers the worker", async () => {
    Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: worker });
    const open = vi.fn();
    const stop = listenForNotificationTaps(open);
    const { answered } = ask("/reviewing/history");
    expect(open).toHaveBeenCalledWith("/reviewing/history");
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
