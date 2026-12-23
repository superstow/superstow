import { afterEach, describe, expect, it, vi } from "vitest";
import { listenForLoadFailures } from "@/lib/ui/load-failures";

/** An unhandled rejection, as the window reports one. */
function rejection(reason: unknown): Event {
  return Object.assign(new Event("unhandledrejection", { cancelable: true }), { reason });
}

describe("listenForLoadFailures", () => {
  let stop: (() => void) | undefined;
  afterEach(() => stop?.());

  it.each([
    {
      what: "a page's code that failed to preload",
      event: () => new Event("vite:preloadError"),
      says: true,
    },
    {
      what: "a page's module that failed to load",
      event: () =>
        rejection(new TypeError("Failed to fetch dynamically imported module: /_build/a.js")),
      says: true,
    },
    {
      what: "a module script another browser failed to import",
      event: () => rejection(new TypeError("Importing a module script failed.")),
      says: true,
    },
    { what: "any other rejection", event: () => rejection(new Error("network")), says: false },
  ])("says when $what", ({ event, says }) => {
    const onFail = vi.fn();
    stop = listenForLoadFailures(onFail);
    window.dispatchEvent(event());
    expect(onFail).toHaveBeenCalledTimes(says ? 1 : 0);
  });

  it("stops listening when told to", () => {
    const onFail = vi.fn();
    listenForLoadFailures(onFail)();
    window.dispatchEvent(new Event("vite:preloadError"));
    expect(onFail).not.toHaveBeenCalled();
  });
});
