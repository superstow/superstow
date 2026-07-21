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

/** Production singleton. */
export const transport: Transport = createHttpTransport({ api });

/** Test factory: an isolated transport over an injected api client (defaults to
 *  the prod one, which the fetch mock patches). Its lock state is its own, and
 *  passing `draftBackend` isolates its draft storage too. */
export function createTestTransport(overrides?: {
  api?: ReturnType<typeof createApiClient>;
  draftBackend?: DraftBackend;
}): Transport {
  return createHttpTransport({ api: overrides?.api ?? api, draftBackend: overrides?.draftBackend });
}
