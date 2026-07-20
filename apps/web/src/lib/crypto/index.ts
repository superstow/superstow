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

export {
  adForMcpWrappedKey,
  adForOpUnderProposal,
  adForProposal,
  adForSnapshot,
  adForWorkingCopy,
  decryptEnvelope,
  EnvelopeError,
  type EnvelopeErrorCode,
  encryptEnvelope,
  type ParsedEnvelope,
  parse,
  serialise,
  TAG_MCP_WRAPPED,
  TAG_OP,
  TAG_PROPOSAL,
  TAG_WORKING_COPY,
} from "./envelope";
export {
  base64ToBytes,
  bytesToBase64,
  computePassphraseHash,
  defaultKdfParams,
  deriveContentKey,
} from "./kdf";
