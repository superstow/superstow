/**
 * Crypto barrel. Re-exports the KDF + envelope + content-key surfaces so
 * call sites can `import { computePassphraseHash, encryptEnvelope, ... }
 * from "@/lib/crypto"` without knowing the internal file split.
 */

export { clearContentKey, getContentKey, setContentKey } from "./content-key";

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
