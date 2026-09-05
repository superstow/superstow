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

import { api, type createApiClient } from "@/lib/api/client";
import type { DraftBackend } from "./drafts-store";
import { createHttpTransport } from "./http";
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
 * There is one shipping transport: IPC, to the local engine.
 *
 * The HTTP transport is no longer a product surface. It talked to a server that
 * held the notes, and both halves of that are gone -- the hosted app was retired
 * and the notes became files on disk. It survives here for exactly one reason,
 * stated plainly because a reader will otherwise assume the web client still
 * exists: **it is the substrate the component suite still runs on.** Those tests
 * install an in-memory API and render components against it.
 *
 * That is a fidelity gap, not a design: the suite exercises a transport the app
 * never uses. Closing it means running the tests through the IPC transport over
 * a fake `invoke`, which is its own piece of work and is recorded as such.
 *
 * Hoisted to a module const so Vite folds it to a literal and Rollup eliminates
 * the branch: no real build can reach `createHttpTransport`, whatever
 * `VITE_DESKTOP` is set to.
 */
const IN_TEST_RUNNER = import.meta.env.MODE === "test";

/** Production singleton. IPC always; the HTTP substrate only under vitest. */
export const transport: Transport = IN_TEST_RUNNER
  ? createHttpTransport({ api })
  : createIpcTransport();

/** Test factory: an isolated transport over an injected api client (defaults to
 *  the prod one, which the fetch mock patches). Its lock state is its own, and
 *  passing `draftBackend` isolates its draft storage too. */
export function createTestTransport(overrides?: {
  api?: ReturnType<typeof createApiClient>;
  draftBackend?: DraftBackend;
}): Transport {
  return createHttpTransport({ api: overrides?.api ?? api, draftBackend: overrides?.draftBackend });
}
