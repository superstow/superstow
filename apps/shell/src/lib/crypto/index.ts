/**
 * Crypto barrel. Re-exports the KDF + envelope surfaces so call sites can
 * `import { computePassphraseHash, encryptEnvelope, ... } from "@/lib/crypto"`
 * without knowing the internal file split.
 *
 * Deliberately exposes no content-key holder: custody of the content key
 * belongs to the transport (`transport.unlock`/`lock`/`isUnlocked`), which
 * keeps it closure-private. These are the primitives; the transport is the
 * only module that applies them to a key.
 */

/** A new note id, in the one shape the bridge also mints (`note_` + 16 Crockford). */
export { newNoteId } from "superstow-crypto-wasm";
export {
  adForProposalMeta,
  canonicalPublicKey,
  decodePublicKey,
  fingerprintOf,
  noteIdForProposal,
  sealSharedKeyForBridge,
  sharedKeyFor,
} from "./bridge";
export {
  adForKeyWrap,
  adForLocalPrefs,
  adForMoveMeta,
  adForMoveUndo,
  adForNoteDraft,
  adForNoteMeta,
  adForOpUnderProposal,
  adForProposal,
  adForSnapshot,
  adForVaultDoc,
  adForWorkingCopy,
  decryptEnvelope,
  EnvelopeError,
  type EnvelopeErrorCode,
  encryptEnvelope,
  type ParsedEnvelope,
  parse,
  serialise,
  TAG_KEY_WRAP,
  TAG_OP,
  TAG_WORKING_COPY,
} from "./envelope";
export {
  base64ToBytes,
  bytesToBase64,
  computePassphraseHash,
  defaultKdfParams,
  deriveKek,
  KDF_FLOOR,
  WeakKdfParamsError,
} from "./kdf";
export {
  generateContentKey,
  unwrapContentKey,
  WrongPassphraseError,
  wrapContentKey,
} from "./key-wrap";
