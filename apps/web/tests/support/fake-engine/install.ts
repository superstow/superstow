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

const PREV = Symbol.for("mondview.fakeEngine.prevTauriInternals");
const MARKER = Symbol.for("mondview.fakeEngine.installed");

type TauriWindow = Window & { __TAURI_INTERNALS__?: unknown };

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
    invoke: (cmd: string, args?: Record<string, unknown>) => dispatch(cmd, args),
  };
}

/** Remove the stub, restoring whatever was there before (usually undefined). */
export function uninstall(): void {
  const w = globalThis.window as TauriWindow | undefined;
  if (!w) return;
  const internals = w.__TAURI_INTERNALS__ as Record<string | symbol, unknown> | undefined;
  if (!internals?.[MARKER]) return;
  const prev = internals[PREV];
  if (prev === undefined) {
    delete w.__TAURI_INTERNALS__;
  } else {
    w.__TAURI_INTERNALS__ = prev;
  }
}
