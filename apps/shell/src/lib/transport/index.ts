/**
 * The transport seam's public surface. The singleton self-constructs on first
 * import, so there is no composition-root wiring to add. Injecting it is a
 * plain module import — the app's DI convention (interface + factory +
 * singleton), not a Solid context.
 *
 * Two implementations satisfy the one `Transport` interface: `HttpTransport`
 * (the web app: seals in the browser, stores ciphertext on the server) and
 * `IpcTransport` (the desktop app: plaintext to the local engine). Every call
 * site only ever sees the interface.
 */

import { transport as selected } from "@transport-impl";
import type { Transport } from "./types";

export type { ApiError, ApiErrorCode } from "@/lib/api/errors";
// The error contract the seam speaks. `HttpTransport` both throws and forwards
// `ApiErrorResponse` (with its `ApiErrorCode`), and every caller classifies on
// it — so it is part of the `Transport` interface's contract, re-exported here
// as the one place a second implementation (the desktop `IpcTransport`) must
// satisfy. `TransportLockedError` is the transport's own locked-vault error.
export { ApiErrorResponse } from "@/lib/api/errors";
export type { EnvelopeErrorCode } from "./errors";
export { EnvelopeError, TransportLockedError } from "./errors";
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
} from "./types";

/**
 * The singleton, chosen at build time by the `@transport-impl` alias rather
 * than a branch here. A branch let Rollup drop the unused implementation's
 * code but not its imports: the browser crypto wasm declares side effects, so
 * it shipped in the desktop bundle regardless. Resolving the import itself
 * means each build only ever imports its own transport.
 *
 * - web: `impl/web.ts` (HTTP, seals in the browser)
 * - desktop and the test runner: `impl/desktop.ts` (IPC to the engine)
 */
export const transport: Transport = selected;
