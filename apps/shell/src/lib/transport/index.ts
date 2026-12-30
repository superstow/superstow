/**
 * The transport seam's public surface. The singleton self-constructs on first
 * import, so there is no composition-root wiring to add. Injecting it is a
 * plain module import — the app's DI convention (interface + factory +
 * singleton), not a Solid context.
 *
 * The one implementation is `HttpTransport`: it seals in the browser and
 * stores ciphertext on the server. Every call site only ever sees the
 * interface.
 */

import { setPrefsSealer } from "@/lib/theme";
// Imported by this exact specifier: the test runner aliases it to the
// in-memory fake (vitest.config.ts), and a relative import would bypass that.
import { transport as selected } from "@/lib/transport/singleton";
import type { Transport } from "./types";

export type { ApiError, ApiErrorCode } from "@/lib/api/errors";
// The error contract the seam speaks. `HttpTransport` both throws and forwards
// `ApiErrorResponse` (with its `ApiErrorCode`), and every caller classifies on
// it — so it is part of the `Transport` interface's contract.
// `TransportLockedError` is the transport's own locked-vault error.
export { ApiErrorResponse } from "@/lib/api/errors";
export type { EnvelopeErrorCode } from "./errors";
export { EnvelopeError, TransportLockedError } from "./errors";
export type {
  AfterUndo,
  CreateAttempt,
  CreateNoteInput,
  DeclinedProposal,
  DecryptedSnapshot,
  Draft,
  DraftsGateway,
  LeftNote,
  LinksFollowed,
  MoveReview,
  NoteDraft,
  NoteDraftsGateway,
  NoteHistoryPage,
  NotesGateway,
  NoteVersion,
  PatchBodyInput,
  ProposalBodyResult,
  ProposalsGateway,
  RestoreVersionInput,
  Transport,
} from "./types";

/** The singleton. Under the test runner it is the in-memory fake. */
export const transport: Transport = selected;

// Here rather than in the theme module, which the public site loads and so must
// not pull in the crypto build. Anything that can unlock has imported this file.
setPrefsSealer(transport.localPrefs);
