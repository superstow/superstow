/**
 * The shared leaf of the desktop IPC seam: invoking a command, translating its
 * errors, and tracking whether the vault is open.
 *
 * Separate from `ipc.ts` because two callers need it. The transport is the data
 * plane; the identity bridge (`lib/desktop/vault.ts`) is the control plane, and
 * it needs the same error translation — a wrong passphrase must arrive as the
 * `ApiErrorResponse` the whole app already classifies on, not as a bare `Error`.
 * Keeping both above a shared leaf avoids a circular import between them.
 *
 * PRODUCTION BUNDLE: desktop-only, reached exclusively through the branch a
 * build-time constant folds away, so Rollup eliminates it from the web build.
 */

import { invoke } from "@tauri-apps/api/core";
import type { ApiErrorCode } from "@/lib/api/errors";
import { ApiErrorResponse } from "@/lib/api/errors";
import { TransportLockedError } from "./errors";

/** The error shape the Rust command layer serialises (its `CommandError` tag).
 *  `code` is what callers branch on; the message is for humans. */
interface IpcError {
  readonly code: string;
  readonly message?: string;
  readonly details?: Record<string, unknown>;
}

function isIpcError(value: unknown): value is IpcError {
  return typeof value === "object" && value !== null && "code" in value;
}

/**
 * Map a Rust `CommandError` code to the `ApiErrorCode` + HTTP-ish status the
 * frontend's error machinery already classifies on. Without this, a caller that
 * branches on `err.code === "conflict"` (the review-conflict reload, say) would
 * silently stop working on desktop, because the IPC error would arrive as a bare
 * `Error`. The status is synthetic — desktop has no HTTP — but it keeps
 * `ApiErrorResponse`'s shape intact so nothing downstream forks.
 */
const CODE_MAP: Record<string, { code: ApiErrorCode; status: number }> = {
  not_found: { code: "not_found", status: 404 },
  invalid_input: { code: "invalid_input", status: 400 },
  conflict: { code: "conflict", status: 409 },
  decrypt: { code: "decryption_failed", status: 400 },
  internal: { code: "server_error", status: 500 },
};

/**
 * Normalise a rejected command into the errors the rest of the app already
 * handles. A locked vault surfaces as the same `TransportLockedError` the HTTP
 * transport throws; everything else becomes an `ApiErrorResponse` carrying the
 * mapped code, so callers branch identically on both platforms.
 */
export function toTransportError(raw: unknown): Error {
  if (!isIpcError(raw)) {
    return raw instanceof Error ? raw : new Error(String(raw));
  }
  if (raw.code === "locked") return new TransportLockedError();
  const mapped = CODE_MAP[raw.code] ?? { code: "server_error" as const, status: 500 };
  return new ApiErrorResponse(mapped.status, {
    code: mapped.code,
    message: raw.message ?? raw.code,
    details: raw.details,
  });
}

/** Invoke a Tauri command, translating any rejection. */
export async function call<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(command, args);
  } catch (raw) {
    throw toTransportError(raw);
  }
}

/**
 * Last-known unlock state.
 *
 * `Transport.isUnlocked()` is synchronous — the route guard in `WorkspaceShell`
 * reads it during render — but the truth lives in Rust. So this mirrors it, and
 * every path that changes the real state writes through here: unlock, lock, the
 * boot probe, and the heartbeat. It began life with no writers at all, which
 * left the desktop guard permanently redirecting to the unlock screen.
 */
let unlocked = false;

export function setUnlocked(value: boolean): void {
  unlocked = value;
}

export function isUnlockedNow(): boolean {
  return unlocked;
}
