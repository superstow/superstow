/**
 * The `drafts` gateway — review working copies, sealed at rest.
 *
 * Deliberately NOT part of `HttpTransport`: a draft never touches the network,
 * so nothing here is HTTP-shaped. It is client-local state that happens to be
 * ciphertext, and the desktop `IpcTransport` will want byte-identical behaviour
 * over the same IndexedDB records. Composing this factory keeps the AD binding
 * and the prune-vs-preserve taxonomy defined ONCE, rather than duplicated per
 * transport implementation — the same consolidation the seam exists to achieve.
 *
 * The key arrives as a thunk rather than a value so the gateway always reads
 * the transport's CURRENT custody state (and so it never holds a reference that
 * could outlive a `lock()`, which zeroes the buffer in place). The thunk stays
 * inside `lib/transport`; it is never exported from the barrel.
 */

import { adForWorkingCopy, decryptEnvelope, EnvelopeError, encryptEnvelope } from "@/lib/crypto";
import { type DraftBackend, getDraftBackend } from "./drafts-store";
import { TransportLockedError } from "./errors";
import type { Draft, DraftsGateway } from "./types";

const textDecoder = new TextDecoder();

/** What we actually seal — `proposalId` is the (plaintext) store key and the
 *  associated data, so it is never part of the payload. */
type SealedDraftFields = Omit<Draft, "proposalId">;

export interface DraftsGatewayConfig {
  /** Reads the live content key, or `null` when the vault is locked. */
  getKey(): Uint8Array | null;
  /** Storage substrate. Defaults to the auto-selected module backend; resolved
   *  per call so the `setDraftBackend` test seam still applies after
   *  construction. */
  backend?: DraftBackend;
}

export function createDraftsGateway({ getKey, backend }: DraftsGatewayConfig): DraftsGateway {
  const store = (): DraftBackend => backend ?? getDraftBackend();

  return {
    async save(draft: Draft): Promise<void> {
      // Requires the key: a plaintext draft on disk would break the posture,
      // so this throws rather than degrading to an unsealed write.
      const key = getKey();
      if (!key) throw new TransportLockedError();
      const sealed: SealedDraftFields = {
        body: draft.body,
        frontmatter: draft.frontmatter,
        path: draft.path,
        updatedAt: draft.updatedAt,
      };
      const envelope = encryptEnvelope(
        JSON.stringify(sealed),
        key,
        adForWorkingCopy(draft.proposalId),
      );
      await store().set(draft.proposalId, envelope);
    },

    async load(proposalId: string): Promise<Draft | null> {
      const envelope = await store().get(proposalId);
      if (envelope === undefined) return null;
      // Read the key AFTER the store round-trip and use it synchronously: a
      // locked vault means "can't read it right now", NOT "the record is bad",
      // so we return null WITHOUT pruning and the draft survives lock/unlock.
      const key = getKey();
      if (!key) return null;
      try {
        const plain = decryptEnvelope(envelope, key, adForWorkingCopy(proposalId));
        const parsed = JSON.parse(textDecoder.decode(plain)) as Partial<SealedDraftFields>;
        return {
          proposalId,
          body: typeof parsed.body === "string" ? parsed.body : "",
          frontmatter:
            parsed.frontmatter &&
            typeof parsed.frontmatter === "object" &&
            !Array.isArray(parsed.frontmatter)
              ? parsed.frontmatter
              : {},
          path: typeof parsed.path === "string" ? parsed.path : null,
          updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : 0,
        };
      } catch (err) {
        // EnvelopeError (wrong key/AD/format) or a JSON parse failure: the
        // record is unusable for this session. Drop it so it doesn't linger.
        if (err instanceof EnvelopeError || err instanceof SyntaxError) {
          await store().delete(proposalId);
          return null;
        }
        throw err;
      }
    },

    async delete(proposalId: string): Promise<void> {
      await store().delete(proposalId);
    },
  };
}
