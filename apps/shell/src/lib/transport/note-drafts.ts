/**
 * Unsaved note text, sealed at rest. Like the review drafts (`drafts.ts`), it is
 * client-local and never touches the network, and it shares their store, under
 * keys a proposal's id cannot be.
 *
 * One record per editor, not per note: two tabs, or a page that left text behind
 * and the page opened after it, each keep their own.
 *
 * A record also holds, sealed with the text, what `patchBody` refuses to share by:
 * the key this page saw its base head under, and whether any of the text was typed
 * while the note was private, which the head does not say (the note can move, or a
 * later head land, under an editor that keeps the text). After a reload they are
 * known only from here: without them, a server could serve the note again under a
 * shared key and private typing put back would be sealed to agents.
 */

import { adForNoteDraft, decryptEnvelope, EnvelopeError, encryptEnvelope } from "@/lib/crypto";
import { type DraftBackend, getDraftBackend } from "./drafts-store";
import { TransportLockedError } from "./errors";
import type { NoteDraft, NoteDraftsGateway } from "./types";

const textDecoder = new TextDecoder();

type SealedFields = Pick<NoteDraft, "body" | "baseSnapshotId" | "typedPrivate" | "updatedAt"> & {
  /** The lowest key the base head was seen under; 0 is the content key. */
  readonly baseKey: number;
};

export interface NoteDraftsConfig {
  /** Reads the live content key, or `null` when the vault is locked. */
  getKey(): Uint8Array | null;
  /** The lowest key this page has seen a head under, if any. */
  headKey(snapshotId: string): number | undefined;
  /** A head this device saw under `key`, before a reload. */
  sawHead(snapshotId: string, key: number): void;
  /** Whether the device record, with what this page knows, has the note as private.
   *  Takes nothing into this page. Never rejects. */
  privateInRecord(noteId: string): Promise<boolean>;
  /** Storage substrate, resolved per call (see `drafts.ts`). */
  backend?: DraftBackend;
}

const notePrefix = (noteId: string) => `note-draft:${noteId}:`;
const recordKey = (noteId: string, id: string) => `${notePrefix(noteId)}${id}`;

function parseFields(plain: Uint8Array): SealedFields | null {
  const { body, baseSnapshotId, typedPrivate, updatedAt, baseKey } = JSON.parse(
    textDecoder.decode(plain),
  ) as Partial<SealedFields>;
  if (typeof body !== "string" || typeof baseSnapshotId !== "string") return null;
  return {
    body,
    baseSnapshotId,
    // Private unless it says otherwise.
    typedPrivate: typedPrivate !== false,
    updatedAt: typeof updatedAt === "number" ? updatedAt : 0,
    baseKey: typeof baseKey === "number" ? baseKey : 0,
  };
}

export function createNoteDraftsGateway({
  getKey,
  headKey,
  sawHead,
  privateInRecord,
  backend,
}: NoteDraftsConfig): NoteDraftsGateway & {
  /** Delete every draft of notes deleted for good. Best effort, and needs no key. */
  forget(noteIds: ReadonlyArray<string>): Promise<void>;
} {
  const store = (): DraftBackend => backend ?? getDraftBackend();

  // Writes run one after another. One still waiting its turn is replaced by the
  // next for its record, so the last asked for wins, and a store that has stopped
  // answering holds no more than one text per record.
  let queue: Promise<unknown> = Promise.resolve();
  const waiting = new Map<string, { envelope: string | null; done: Promise<void> }>();

  function inOrder(work: () => Promise<void>): Promise<void> {
    const run = queue.then(work);
    queue = run.catch(() => undefined);
    return run;
  }

  /** Write `envelope` to a record, or delete the record for null. */
  function write(key: string, envelope: string | null): Promise<void> {
    const queued = waiting.get(key);
    if (queued) {
      queued.envelope = envelope;
      return queued.done;
    }
    const entry = { envelope, done: Promise.resolve() };
    entry.done = inOrder(() => {
      waiting.delete(key);
      return entry.envelope === null ? store().delete(key) : store().set(key, entry.envelope);
    });
    waiting.set(key, entry);
    return entry.done;
  }

  async function open(
    noteId: string,
    key: string,
    contentKey: Uint8Array,
  ): Promise<NoteDraft | null> {
    const envelope = await store().get(key);
    // Locked meanwhile, or unlocked as someone else: it cannot be read now, which
    // is not the same as unusable, so the record is left.
    if (envelope === undefined || getKey() !== contentKey) return null;
    let fields: SealedFields | null = null;
    try {
      fields = parseFields(decryptEnvelope(envelope, contentKey, adForNoteDraft(noteId)));
    } catch (err) {
      if (!(err instanceof EnvelopeError || err instanceof SyntaxError)) throw err;
    }
    if (!fields) {
      // Unusable under this key, as a review draft would be: dropped.
      write(key, null).catch(() => undefined);
      return null;
    }
    sawHead(fields.baseSnapshotId, fields.baseKey);
    const { baseKey, ...rest } = fields;
    return { noteId, id: key.slice(notePrefix(noteId).length), ...rest };
  }

  return {
    async save({ noteId, id, ...draft }): Promise<boolean> {
      const key = getKey();
      if (!key) throw new TransportLockedError();
      const fields: SealedFields = {
        ...draft,
        baseKey: headKey(draft.baseSnapshotId) ?? 0,
      };
      const envelope = encryptEnvelope(JSON.stringify(fields), key, adForNoteDraft(noteId));
      await write(recordKey(noteId, id), envelope);
      return privateInRecord(noteId);
    },

    async list(noteId) {
      const contentKey = getKey();
      if (!contentKey) return [];
      // What was asked for before this is part of the answer.
      await queue;
      const keys = await store().keys(notePrefix(noteId));
      const drafts = await Promise.all(keys.map((key) => open(noteId, key, contentKey)));
      return drafts.filter((draft) => draft !== null).sort((a, b) => b.updatedAt - a.updatedAt);
    },

    delete: (noteId, id) => write(recordKey(noteId, id), null),

    async forget(noteIds) {
      await inOrder(async () => {
        for (const noteId of noteIds) {
          for (const key of await store().keys(notePrefix(noteId))) {
            write(key, null).catch(() => undefined);
          }
        }
      }).catch(() => undefined);
    },
  };
}
