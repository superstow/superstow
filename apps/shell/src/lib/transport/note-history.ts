/**
 * A note's history: the versions the server keeps, listed by id and time,
 * each opened here with the key it was sealed under, and put back as a new
 * save. The server never opens one: it lists ids and times and hands over
 * sealed bytes.
 */

import { ApiErrorResponse } from "@/lib/api/errors";
import type { NoteVersionsPage } from "@/lib/api/types";
import type { ApiClient, KeySession, SealedVault } from "./context";
import type { NoteBodies } from "./note-bodies";
import type { DecryptedSnapshot, NoteHistoryPage, RestoreVersionInput } from "./types";

const textDecoder = new TextDecoder();

interface NoteHistoryContext {
  readonly api: ApiClient;
  readonly vault: SealedVault;
  readonly session: Pick<KeySession, "requireKey">;
  readonly bodies: Pick<NoteBodies, "patchBody">;
}

function historyPage(page: NoteVersionsPage): NoteHistoryPage {
  return {
    versions: page.versions.map((v) => ({
      snapshotId: v.snapshot_id,
      bodyId: v.body_id,
      createdAt: v.created_at,
      current: v.current,
      ...(v.author ? { author: v.author } : {}),
    })),
    next: page.next ?? null,
    sessionGapMs: page.session_gap_seconds * 1000,
    kept:
      page.kept_by && page.kept_days !== undefined
        ? { by: page.kept_by, days: page.kept_days }
        : null,
  };
}

export type NoteHistory = ReturnType<typeof createNoteHistory>;

export function createNoteHistory({ api, vault, session, bodies }: NoteHistoryContext) {
  /** The version's text, and the key it opened under. Opened as the version
   *  asked for: its note and snapshot ids are bound into what sealed it, so
   *  bytes of another version or another note will not open here. */
  async function openVersion(
    noteId: string,
    snapshotId: string,
  ): Promise<{ readonly body: string; readonly sealKey: number }> {
    session.requireKey();
    const snap = await api.notes.version(noteId, snapshotId);
    if (snap.note_id !== noteId || snap.snapshot_id !== snapshotId) {
      throw new ApiErrorResponse(404, {
        code: "not_found",
        message: `server returned ${snap.note_id}/${snap.snapshot_id} for ${noteId}/${snapshotId}`,
      });
    }
    const sealKey = snap.seal_key ?? 0;
    const plain = vault.openBody(noteId, snapshotId, snap.ciphertext, sealKey);
    return { body: textDecoder.decode(plain), sealKey };
  }

  return {
    async history(noteId: string, opts?: { readonly before?: string }): Promise<NoteHistoryPage> {
      session.requireKey();
      return historyPage(await api.notes.versions(noteId, opts?.before));
    },

    async readVersion(noteId: string, snapshotId: string): Promise<string> {
      return (await openVersion(noteId, snapshotId)).body;
    },

    // Opened again here rather than taken from the caller, so what is written
    // is the version's own text. Then a save like any other: sealed under the
    // key the gate gives, charged against storage, refused on a moved head.
    async restoreVersion(noteId: string, input: RestoreVersionInput): Promise<DecryptedSnapshot> {
      const version = await openVersion(noteId, input.snapshotId);
      return bodies.patchBody(noteId, {
        body: version.body,
        previousSnapshotId: input.previousSnapshotId,
        opCount: input.opCount,
        restoredFrom: version.sealKey,
      });
    },
  };
}
