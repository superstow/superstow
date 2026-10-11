/**
 * Installing the fake engine: stub the exact global Tauri's own wrapper
 * calls, and route every `invoke` to the command handlers.
 *
 * This mirrors the HTTP mock's `install()` contract so suite migration is an
 * import-path change: `install()` re-seeds (cheap, synchronous) and is
 * idempotent about the global stub.
 */

import { dispatch } from "./handlers";
import { seed } from "./seed";

const PREV = Symbol.for("remstow.fakeEngine.prevTauriInternals");
const MARKER = Symbol.for("remstow.fakeEngine.installed");

type TauriWindow = Window & {
  __TAURI_INTERNALS__?: unknown;
  __TAURI_EVENT_PLUGIN_INTERNALS__?: unknown;
};

/**
 * Tauri's `listen` registers a callback, then asks the event plugin for a
 * listener id. The fake engine emits no events, so these only have to let a
 * desktop surface subscribe to realtime without throwing: without them every
 * subscription is an unhandled rejection, which fails the whole test run.
 */
let nextCallbackId = 1;
function eventPlugin(cmd: string): Promise<unknown> | undefined {
  if (cmd === "plugin:event|listen") return Promise.resolve(nextCallbackId++);
  if (cmd === "plugin:event|unlisten") return Promise.resolve(null);
  return undefined;
}

/**
 * Re-seed the store and ensure the `invoke` stub is in place. Safe to call in
 * every suite's beforeEach: seeding is synchronous and re-wrapping the global
 * is a no-op once installed.
 */
export function install(): void {
  seed();
  const w = globalThis.window as TauriWindow | undefined;
  if (!w) return;
  const internals = w.__TAURI_INTERNALS__ as Record<string, unknown> | undefined;
  if (internals && (internals as Record<symbol, unknown>)[MARKER]) return;
  w.__TAURI_INTERNALS__ = {
    ...(internals ?? {}),
    [PREV]: internals,
    [MARKER]: true,
    transformCallback: () => nextCallbackId++,
    invoke: (cmd: string, args?: Record<string, unknown>) =>
      eventPlugin(cmd) ?? dispatch(cmd, args),
  };
  w.__TAURI_EVENT_PLUGIN_INTERNALS__ ??= { unregisterListener: () => {} };
}

/** Remove the stub, restoring whatever was there before (usually undefined). */
export function uninstall(): void {
  const w = globalThis.window as TauriWindow | undefined;
  if (!w) return;
  const internals = w.__TAURI_INTERNALS__ as Record<string | symbol, unknown> | undefined;
  if (!internals?.[MARKER]) return;
  Reflect.deleteProperty(w, "__TAURI_EVENT_PLUGIN_INTERNALS__");
  const prev = internals[PREV];
  if (prev === undefined) {
    delete w.__TAURI_INTERNALS__;
  } else {
    w.__TAURI_INTERNALS__ = prev;
  }
}
