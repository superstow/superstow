/**
 * The transport seam's public surface. The production singleton wraps the prod
 * ciphertext `api` client; it self-constructs on first import (like `api` and
 * `sessionStore`), so there is no composition-root wiring to add. Injecting it
 * is a plain module import — the app's established DI convention (interface +
 * factory + singleton), not a Solid context.
 *
 * A future `IpcTransport` would be swapped in here (one line) and every call
 * site — which only ever sees the plaintext `Transport` interface — is unchanged.
 */

import { createIpcTransport } from "./ipc";
import type { Transport } from "./types";

export type { ApiError, ApiErrorCode } from "@/lib/api/errors";
// The error contract the seam speaks. `HttpTransport` both throws and forwards
// `ApiErrorResponse` (with its `ApiErrorCode`), and every caller classifies on
// it — so it is part of the `Transport` interface's contract, re-exported here
// as the one place a second implementation (the desktop `IpcTransport`) must
// satisfy. `TransportLockedError` is the transport's own locked-vault error.
export { ApiErrorResponse } from "@/lib/api/errors";
export type { DraftBackend } from "./drafts-store";
export { TransportLockedError } from "./errors";
export type {
  CreateNoteInput,
  DecryptedSnapshot,
  Draft,
  DraftsGateway,
  NotesGateway,
  PairingsGateway,
  PatchBodyInput,
  ProposalBodyResult,
  ProposalsGateway,
  Transport,
  WrappedContentKey,
} from "./types";

/**
 * There is one transport: IPC, to the local engine.
 *
 * The HTTP transport is gone as a runtime path. Under vitest the singleton is
 * still `createIpcTransport()` — the component suite runs against the fake
 * engine over the stubbed `__TAURI_INTERNALS__.invoke` global (see
 * `tests/support/fake-engine`), so tests exercise the same transport, the same
 * error translation and the same wire shapes the shipped app uses.
 */
export const transport: Transport = createIpcTransport();

/** Test factory: a fresh IPC transport instance. Isolation comes from the
 *  fake engine's seeded store, not from the transport instance. */
export function createTestTransport(): Transport {
  return createIpcTransport();
}
