/**
 * Note bodies: opening and sealing them, the session's cache of opened ones,
 * and the two body calls of the notes gateway, `readBody` and `patchBody`.
 */

import { ApiErrorResponse, apiDetail, isApiStatus, personRefusal } from "@/lib/api/errors";
import type { NoteSnapshot } from "@/lib/api/types";
import { eachLimited } from "@/lib/notes/search";
import type { ApiClient, KeySession, SealedVault, SessionState } from "./context";
import type { Decision, Refusal } from "./seal-gate";
import { OLDER_KEY_MESSAGE, rotationFirst, UNOPENABLE_MESSAGE } from "./sealed-vault";
import type { DecryptedSnapshot, PatchBodyInput } from "./types";

const textDecoder = new TextDecoder();

/** An unsaved edit put back, typed while the note was private, on a note shared now. */
const TYPED_PRIVATE_MESSAGE =
  "This text was typed while the note was private, and the note is shared with agents now, so it was not saved. Copy it to keep it.";

/** An earlier version put back, written while the note was private, on a note shared now. */
const RESTORED_PRIVATE_MESSAGE =
  "This version was written while the note was private, and the note is shared with agents now, so it was not restored. Copy its text to keep it.";

/** A new head as a patch sends it: sealed, so its nonce and associated data are inside. */
export const sealedHead = (
  snapshotId: string,
  payload: string,
  opCount: number,
  sealKey: number,
) => ({
  snapshot_id: snapshotId,
  payload,
  nonce: "",
  associated_data: "",
  op_count: opCount,
  seal_key: sealKey,
});

/** Reject a server that answered with a different note than the one asked
 *  for. The AD is built from `snap.note_id`, so a substituted note would
 *  decrypt cleanly against its own AD and hand back a valid-but-wrong body.
 *  Surfaces as `not_found`: the requested note cannot be shown either way. */
function assertSameNote(snap: NoteSnapshot, noteId: string): void {
  if (snap.note_id !== noteId) {
    throw new ApiErrorResponse(404, {
      code: "not_found",
      message: `server returned note ${snap.note_id} for requested ${noteId}`,
    });
  }
}

/** How many notes one request for bodies asks for (the server's limit). */
const BODIES_PER_REQUEST = 100;
/** How many of those requests run at once. */
const BODY_REQUESTS_AT_ONCE = 4;

/** Whether the server refused a write because the note was re-sealed since
 *  this tab read it. The key it names is never used. */
export function wasResealed(err: unknown): boolean {
  return isApiStatus(err, 409) && typeof apiDetail(err, "seal_key") === "number";
}

interface NoteBodiesContext {
  readonly api: ApiClient;
  readonly vault: SealedVault;
  readonly session: Pick<KeySession, "requireKey">;
  readonly state: Pick<
    SessionState,
    "bodies" | "firstHeads" | "openedMade" | "headKeys" | "warming"
  >;
}

export type NoteBodies = ReturnType<typeof createNoteBodies>;

export function createNoteBodies({ api, vault, session, state }: NoteBodiesContext) {
  const { requireKey } = session;
  const { bodies, firstHeads, openedMade, headKeys } = state;

  // Opens with the key the snapshot names: a shared note's head is under the
  // shared key, a private one's under the content key.
  function openSnapshot(snap: NoteSnapshot, opened = false): DecryptedSnapshot {
    const plain = vault.openBody(
      snap.note_id,
      snap.snapshot_id,
      snap.ciphertext,
      snap.seal_key ?? 0,
    );
    // Only once the body opens: a key a read could not open names nothing.
    vault.gate.observeBody(snap.note_id, snap.seal_key ?? 0, opened);
    sawHead(snap.snapshot_id, snap.seal_key ?? 0);
    return {
      noteId: snap.note_id,
      snapshotId: snap.snapshot_id,
      opCount: snap.op_count,
      body: textDecoder.decode(plain),
    };
  }

  /** A body write the gate refused. A save's refusal is a conflict, as the
   *  server answers a write under a key the note left, and the editor reads
   *  again. An accept's is not code "conflict": the review queue answers those
   *  with its changed-text dialog, and the person has to read this one. */
  function bodyRefusal(refusal: Refusal, kind: "save" | "accept"): ApiErrorResponse {
    if (refusal.code === "rotate_first") return rotationFirst();
    // Not read again by the editor: reading it would change nothing.
    const blocked = {
      older_key: OLDER_KEY_MESSAGE,
      no_record: vault.noRecordMessage(),
      unopenable: UNOPENABLE_MESSAGE,
    } as const;
    if (refusal.code in blocked) {
      return personRefusal(blocked[refusal.code as keyof typeof blocked]);
    }
    const message =
      refusal.code === "quarantined"
        ? "This note could not be opened, so nothing new is written to it. Remove it instead."
        : refusal.code === "would_share"
          ? "This note's sharing changed in another tab or device. Open it again, then accept."
          : "This note moved to a newer shared key since it was read. Nothing was saved. Open it again.";
    return new ApiErrorResponse(
      409,
      {
        code: kind === "accept" ? "invalid_input" : "conflict",
        message,
        // Saving on top of their version again cannot help: only opening it can. A
        // stale key can: Keep mine reads their version first.
        ...(refusal.code === "stale_key" ? {} : { details: { sharing_changed: true } }),
      },
      true,
    );
  }

  // Sealed under the key the gate gives, never one the server names. If the
  // note is re-sealed before the write lands, the head moved and the write is
  // refused as stale. A refused body is dropped, so the next open reads it
  // again, and the gate takes the key it opens under.
  function sealSnapshot(
    noteId: string,
    body: string,
    under: Decision,
    kind: "save" | "accept",
  ): { snapshotId: string; ciphertext: string; sealKey: number } {
    if (!under.ok) {
      const { code } = under.refusal;
      // Not read again by the editor: reading it changes nothing.
      if (code === "quarantined" || code === "stale_key" || code === "would_share") {
        bodies.delete(noteId);
      }
      throw bodyRefusal(under.refusal, kind);
    }
    return { ...vault.sealBody(noteId, body, under.key), sealKey: under.key };
  }

  // The vault's session, bumped on lock and unlock, so a read that lands after one
  // cannot put a body back into the cache.
  const generation = () => vault.session();
  const sawHead = (snapshotId: string, key: number): void => {
    headKeys.set(snapshotId, Math.min(headKeys.get(snapshotId) ?? key, key));
  };

  /** The key a head this page opened was under, or 0 for one it did not. */
  const headKey = (snapshotId: string): number => headKeys.get(snapshotId) ?? 0;

  /** The cached body, if it was read from the note's current head. */
  function cached(noteId: string): { readonly snap: DecryptedSnapshot | null } | undefined {
    const head = vault.headOf(noteId);
    const hit = bodies.get(noteId);
    return head !== null && hit?.snapshotId === head ? hit : undefined;
  }

  /** Cache a body read from `snapshotId`. A read that started before a newer
   *  write may land after it; it never replaces a body that is current. */
  function keep(
    noteId: string,
    snapshotId: string,
    gen: number,
    snap: DecryptedSnapshot | null,
  ): void {
    if (gen !== generation()) return;
    // A different snapshot than the current one: either a read that started
    // before a newer write, or a newer head this tab has not listed yet.
    // Either way the entry held now is in doubt, so drop it, never serve it.
    if (cached(noteId) !== undefined && snapshotId !== vault.headOf(noteId)) {
      bodies.delete(noteId);
      return;
    }
    bodies.set(noteId, { snapshotId, snap });
  }

  /** Read every listed note whose body is not cached at its current head,
   *  a hundred to a request. The server may answer a request in part (it caps
   *  how much one response carries); the rest is asked for again. A request
   *  that fails leaves its notes uncached, so the next search asks again.
   *  Resolves false when a request failed. */
  async function loadBodies(noteIds: ReadonlyArray<string>, gen = generation()): Promise<boolean> {
    // A note with no head (a placeholder) has no body to fetch.
    const wanted = noteIds.filter((id) => vault.headOf(id) !== null && cached(id) === undefined);
    const chunks: string[][] = [];
    for (let i = 0; i < wanted.length; i += BODIES_PER_REQUEST) {
      chunks.push(wanted.slice(i, i + BODIES_PER_REQUEST));
    }
    let complete = true;
    await eachLimited(chunks, BODY_REQUESTS_AT_ONCE, async (chunk) => {
      let pending = chunk;
      while (pending.length > 0) {
        let heads: ReadonlyArray<NoteSnapshot>;
        try {
          heads = await api.notes.heads(pending);
        } catch {
          complete = false;
          return;
        }
        if (gen !== generation()) return;
        // Keyed by the id the snapshot names, which is also what its AD binds:
        // a body the server files under another note's id will not open there.
        const byId = new Map(heads.map((h) => [h.note_id, h]));
        for (const id of pending) {
          const head = byId.get(id);
          if (!head) continue;
          let opened: DecryptedSnapshot | null = null;
          try {
            opened = openSnapshot(head);
          } catch {
            // Unreadable or empty: kept as no body, so it is not fetched
            // again until it changes. It can still match on its title.
          }
          keep(id, head.snapshot_id, gen, opened);
        }
        // Gone since the list, or past the response's cap: ask again for the
        // ones that did not come back, until a round brings nothing new.
        const next = pending.filter((id) => !byId.has(id));
        if (next.length === pending.length) return;
        pending = next;
      }
    });
    return complete;
  }

  // One warm-up at a time: search waits for one already running rather than
  // asking for the same bodies again.
  function warm(): Promise<void> {
    if (state.warming) return state.warming;
    const gen = generation();
    const run: Promise<void> = vault
      .listNotes()
      .then(async (live) => {
        await loadBodies(
          live.map((n) => n.note_id),
          gen,
        );
      })
      .finally(() => {
        // Only its own: a lock may have started another since.
        if (state.warming === run) state.warming = null;
      });
    state.warming = run;
    return run;
  }

  // Strict reader for a *sealed* snapshot. It deliberately does NOT treat an
  // empty ciphertext as an empty body: an empty ciphertext is unauthenticated,
  // and trusting a server-sent "" would let the server blank a note and bait
  // a destructive overwrite on the next save.
  async function readBody(
    noteId: string,
    opts?: {
      readonly fresh?: boolean;
      readonly opened?: boolean;
      readonly overwriting?: boolean;
    },
  ): Promise<DecryptedSnapshot> {
    requireKey();
    if (opts?.opened && firstHeads.has(noteId)) openedMade.add(noteId);
    // Opening one a listing has moved is read again: it is what ends its private mark.
    if (!opts?.fresh && !(opts?.opened && vault.gate.isRaised(noteId))) {
      const hit = cached(noteId)?.snap;
      if (hit) return hit;
    }
    const gen = generation();
    const snap = await api.notes.get(noteId);
    assertSameNote(snap, noteId);
    // Overwriting it is opening it only where the person's own rules share the place
    // this device last wrote it at: a copy shared behind their back keeps the mark.
    const asOpened =
      opts?.opened === true || (opts?.overwriting === true && vault.gate.vouches(noteId));
    const opened = openSnapshot(snap, asOpened);
    keep(noteId, snap.snapshot_id, gen, opened);
    return opened;
  }

  async function patchBody(noteId: string, input: PatchBodyInput): Promise<DecryptedSnapshot> {
    // Whether the person's own rules share the note as the save is asked for, before
    // any wait: what happens while it waits is not what they asked to save into.
    const vouchedWhenAsked = vault.gate.vouches(noteId);
    // No lock and no read of the documents here, so this is how a save learns of
    // another tab's Disconnect, floor or quarantine.
    await vault.syncRecord();
    let under = vault.gate.body(noteId, "save");
    // O1 is as of the last read of the documents, and a save reads none. Asked again
    // on a fresh read: a server back on its feet, or another tab's rotation caught
    // between two reads, should not cost a save the person has to retry.
    if (!under.ok && (under.refusal.code === "older_key" || under.refusal.code === "unopenable")) {
      await vault.refresh().catch(() => undefined);
      under = vault.gate.body(noteId, "save");
    }
    if (!under.ok && under.refusal.code === "rotate_first") {
      await vault.settleRotation();
      under = vault.gate.body(noteId, "save");
    }
    // Typed where this page saw the note private: opening it since, on a head a
    // server and a bridge can make, does not hand that text to agents.
    const typedPrivate =
      input.typedPrivate === true ||
      (input.typedOn !== undefined && (headKeys.get(input.typedOn) ?? 0) === 0);
    // Unless the person asked for this save and their own rules share the place this
    // device last wrote the note at (G9), from the ask to now. Not where this page
    // re-sealed the head the save builds on, nor where it builds on a head such a
    // re-seal wrote: the person shared it here, and the editor asks them about the
    // text first. Whatever card was shown, without that answer it is refused here.
    const sharedHere =
      vault.resealedHere(noteId, input.previousSnapshotId) !== null ||
      vault.wasResealedHere(noteId, input.previousSnapshotId);
    const rulesShareIt =
      input.asked === true && vouchedWhenAsked && vault.gate.vouches(noteId) && !sharedHere;
    if (typedPrivate && under.ok && under.key > 0 && !rulesShareIt) {
      throw personRefusal(TYPED_PRIVATE_MESSAGE, { typed_private: true });
    }
    // Nor does putting back a version only ever sealed under the content key.
    if (input.restoredFrom === 0 && under.ok && under.key > 0) {
      throw personRefusal(RESTORED_PRIVATE_MESSAGE);
    }
    const { snapshotId, ciphertext, sealKey } = sealSnapshot(noteId, input.body, under, "save");
    const gen = generation();
    let snap: NoteSnapshot;
    try {
      snap = await api.notes.patch(noteId, {
        snapshot: sealedHead(snapshotId, ciphertext, input.opCount, sealKey),
        ops: [],
        // A rotation this tab ran since the read, as the one this save paid,
        // re-sealed that head without changing its text.
        previous_snapshot_id: vault.rebased(noteId, input.previousSnapshotId),
      });
    } catch (err) {
      // Refused, it may be, by a batch of this page's own that wrote the note's text:
      // whoever asked can tell once that is applied here.
      if (isApiStatus(err, 409)) await vault.batchSettled();
      // Refused as stale: whatever this tab holds for it is not the head.
      bodies.delete(noteId);
      // A revoke landed that this page did not see, as a DELETE with no answer
      // can. The key moves now, which re-seals the head, so the text is read
      // again like any other note that changed key.
      if (apiDetail(err, "rotation_owed") === true) {
        vault.gate.owe();
        await vault.settleRotation();
        await vault.refresh().catch(() => undefined);
        throw bodyRefusal({ code: "stale_key", current: vault.gate.version() }, "save");
      }
      // Re-sealed since: the listing has to see it too, or the lower of the
      // listing and the next read still says the old key.
      if (wasResealed(err)) {
        await vault.refresh().catch(() => undefined);
        // G9 keeps it on key 0, and would again.
        const again = vault.gate.bodyAgain(noteId, "save", sealKey);
        if (!again.ok && again.refusal.code === "would_share") {
          throw bodyRefusal(again.refusal, "save");
        }
      }
      throw err;
    }
    // We hold the plaintext we just sealed — no need to re-decrypt.
    const saved = {
      noteId,
      snapshotId: snap.snapshot_id,
      opCount: snap.op_count,
      body: input.body,
    };
    // The server does not echo this tab's own write, so move the head here.
    vault.setHead(noteId, snap.snapshot_id);
    vault.gate.wrote(noteId, sealKey);
    sawHead(snap.snapshot_id, sealKey);
    void vault.syncRecord();
    keep(noteId, snap.snapshot_id, gen, saved);
    return saved;
  }

  /** The head this tab's own re-seal made of `snapshotId`, as the head the text on
   *  it was read from. Never one only a listing names: a server can make those. */
  function resealedHere(noteId: string, snapshotId: string): string | null {
    const to = vault.resealedHere(noteId, snapshotId);
    if (to === null) return null;
    // Sealed by this tab under that key: what is typed on it now is typed on that.
    // Whether the note was private when it was typed is the text's own mark.
    sawHead(to.snapshotId, to.key);
    return to.snapshotId;
  }

  return {
    generation,
    openSnapshot,
    resealedHere,
    bodyRefusal,
    sealSnapshot,
    sawHead,
    headKey,
    cached,
    keep,
    loadBodies,
    warm,
    readBody,
    patchBody,
  };
}
