/**
 * The proposals gateway: the review queue's rows opened, and accepting,
 * rejecting, dismissing and undoing them.
 */

import { ApiErrorResponse, apiDetail, isApiStatus, personRefusal } from "@/lib/api/errors";
import type { Frontmatter, FrontmatterChange, Proposal } from "@/lib/api/types";
import {
  adForOpUnderProposal,
  adForProposal,
  adForProposalMeta,
  decryptEnvelope,
  EnvelopeError,
  encryptEnvelope,
  noteIdForProposal,
} from "@/lib/crypto";
import { PlanError } from "@/lib/folders/plan";
import { pathRefusal } from "@/lib/notes/links";
import {
  applyFrontmatterChanges,
  parseFrontmatterChanges,
  revertFrontmatterChanges,
} from "@/lib/proposals/frontmatter-changes";
import type { DecryptedProposal } from "@/lib/proposals/proposal-data";
import type { ApiClient, KeySession, NoteChanges, SealedVault, SessionState } from "./context";
import {
  ALREADY_SETTLED,
  keptBehindMessage,
  PROPOSAL_GONE,
  UNDO_GONE,
  UNDO_OLDER_KEY,
  UNDO_REFUSED,
} from "./errors";
import { type NoteBodies, sealedHead, wasResealed } from "./note-bodies";
import { createNoteMoves } from "./note-moves";
import { liveNoteIn, type NoteWrites } from "./note-writes";
import { OLDER_KEY_MESSAGE, type Writer } from "./sealed-vault";
import type { AfterUndo, DeclinedProposal, LeftNote, ProposalBodyResult, Transport } from "./types";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/** A row's version when it is created: a higher one has been written to since. */
const META_VERSION_AT_CREATE = 1;

/** Not code "conflict": the review queue answers that with its changed-text
 *  dialog, and the person has to read this. */
const acceptRefused = (message: string) => personRefusal(message);

/** A gateway's answer, which says nothing of what the server behind it did: the
 *  request may have landed, or land yet. The note and proposal routes never
 *  answer so. */
const GATEWAY_STATUSES: ReadonlySet<number> = new Set([502, 503, 504]);

/** Whether a failed write was refused by the server, so it did not land: an
 *  answer, and not a gateway's. */
function wasRefused(err: unknown): err is ApiErrorResponse {
  return err instanceof ApiErrorResponse && !GATEWAY_STATUSES.has(err.status);
}

interface ProposalsContext {
  readonly api: ApiClient;
  readonly vault: SealedVault;
  readonly session: Pick<KeySession, "getKey" | "requireKey">;
  readonly state: Pick<
    SessionState,
    "bodies" | "acceptedTargets" | "openedChanges" | "acceptedChanges" | "firstHeads" | "openedMade"
  >;
  readonly bodies: Pick<NoteBodies, "bodyRefusal" | "sealSnapshot">;
  readonly writes: Pick<
    NoteWrites,
    | "updateMeta"
    | "createHeld"
    | "stampMade"
    | "purgePlan"
    | "movingPlan"
    | "textsLanded"
    | "linksFollowing"
  >;
}

export function createProposalsGateway({
  api,
  vault,
  session,
  state,
  bodies: noteBodies,
  writes,
}: ProposalsContext): Transport["proposals"] {
  const { requireKey } = session;
  const { bodies, acceptedTargets, openedChanges, acceptedChanges, firstHeads, openedMade } = state;
  const { bodyRefusal, sealSnapshot } = noteBodies;
  const { updateMeta, createHeld, stampMade, purgePlan } = writes;

  /** The proposals the server lists, or null when that did not load or is no list. */
  async function listed(status: "pending" | "resolved"): Promise<ReadonlyArray<Proposal> | null> {
    const rows: unknown = await api.proposals.list(status).catch(() => null);
    return Array.isArray(rows) ? rows : null;
  }

  /** Whether the queue still holds a proposal, or null when it did not load. */
  async function isWaiting(proposalId: string): Promise<boolean | null> {
    const waiting = await listed("pending");
    return waiting?.some((p) => p.proposal_id === proposalId) ?? null;
  }

  /** What to say of a refused accept or dismiss. A not_found can be the
   *  proposal's or that of a note the accept needs: the queue tells which. Any
   *  other refusal, or one the queue cannot settle, stays as it is. */
  async function saidIfGone(err: unknown, proposalId: string): Promise<unknown> {
    if (!(err instanceof ApiErrorResponse) || err.code !== "not_found") return err;
    return (await isWaiting(proposalId)) === false ? personRefusal(PROPOSAL_GONE) : err;
  }

  /** Never landed, whichever surface asks. Its text goes no further than the screen. */
  async function refuseKeptBehind(proposal: Proposal): Promise<void> {
    const verdict = vault.keptBehind(proposal);
    if (verdict === "no") return;
    // An old row of one settled elsewhere says nothing about a bridge.
    if ((await isWaiting(proposal.proposal_id)) === false) {
      throw acceptRefused("This proposal was already settled, so nothing was accepted.");
    }
    if (verdict === "unsure") throw acceptRefused(OLDER_KEY_MESSAGE);
    const bridges = await api.bridges.list().catch(() => []);
    const label = bridges.find((b) => b.bridge_id === proposal.pairing_id)?.label;
    throw acceptRefused(
      `${keptBehindMessage(label ?? "The bridge that filed it")} Nothing was accepted.`,
    );
  }

  const moves = createNoteMoves({
    vault,
    session,
    writes,
    saidIfGone,
    listed,
    wasRefused,
  });

  /**
   * A note an earlier try at an accept made, now that the accept has landed. In
   * the trash, it comes back. Its text and place become what this try asked only
   * if nothing has touched it since it was made: a proposal still pending says
   * nothing about the note, which the person may have moved or typed in, or
   * accepted an edit on. So its head has to be the very one that try made, here in
   * this page. Says what became of it: "as asked", "as it was" if it stays as it is
   * and differs from what was asked, or "moved only" if its text changed once the
   * move had landed.
   */
  async function settleKept(
    w: Writer,
    noteId: string,
    wanted: { path: string | null; frontmatter: Frontmatter },
    body: string,
  ): Promise<"as asked" | "as it was" | "moved only"> {
    const kept = vault.peek(noteId);
    if (!kept) throw new PlanError("not_found", "note not found");
    const metaUntouched = vault.metaVersionOf(noteId) === META_VERSION_AT_CREATE;
    if (kept.deleted_at !== null) {
      await w.mutate(() => ({ notes: [{ noteId, trashed: false }] }));
    }
    const readHead = async () => {
      const snap = await api.notes.get(noteId);
      try {
        const under = snap.seal_key ?? 0;
        const text = textDecoder.decode(
          vault.openBody(noteId, snap.snapshot_id, snap.ciphertext, under),
        );
        vault.gate.observeBody(noteId, under);
        return { snap, text };
      } catch {
        return { snap, text: null };
      }
    };
    const moved =
      kept.path !== wanted.path ||
      JSON.stringify(kept.frontmatter) !== JSON.stringify(wanted.frontmatter);
    const before = await readHead();
    if (!moved && before.text === body) return "as asked";
    if (before.text === null || !metaUntouched) return "as it was";
    if (!firstHeads.get(noteId)?.has(before.snap.snapshot_id)) return "as it was";
    if (moved) {
      // A save landing after that read is not this text: the move re-seals only the
      // head it was checked against.
      const head = before.snap.snapshot_id;
      const landed = await w
        .mutate((s) => {
          const note = s.notes.get(noteId);
          if (!note) throw new PlanError("not_found", "note not found");
          const { path, frontmatter } = wanted;
          return { notes: [{ noteId, head, meta: { ...note.meta, path, frontmatter } }] };
        })
        .then(
          () => true,
          (err: unknown) => {
            if (err instanceof PlanError && err.code === "conflict") return false;
            throw err;
          },
        );
      if (!landed) return "as it was";
    }
    if (before.text === body) return "as asked";
    return w.retry(async () => {
      // An edit can land with no lock, so what this replaces is checked against
      // this read, and the server refuses a write on any head but this one. A
      // re-seal in between moves the head and not the text.
      const { snap, text } = await readHead();
      if (text !== before.text) return moved ? "moved only" : "as it was";
      const under = vault.gate.body(noteId, "accept");
      const { snapshotId, ciphertext, sealKey } = sealSnapshot(noteId, body, under, "accept");
      const saved = await api.notes.patchLocked(noteId, {
        snapshot: sealedHead(snapshotId, ciphertext, snap.op_count + 1, sealKey),
        ops: [],
        previous_snapshot_id: snap.snapshot_id,
      });
      vault.setHead(noteId, saved.snapshot_id);
      vault.gate.wrote(noteId, sealKey);
      bodies.delete(noteId);
      return "as asked" as const;
    }, wasResealed);
  }

  /** How History lists a settled proposal, or undefined when it is not listed
   *  (it is not settled, or was long enough ago to be deleted) or the list did
   *  not load. */
  async function settledAs(proposalId: string): Promise<Proposal["status"] | undefined> {
    const resolved = await listed("resolved");
    return resolved?.find((p) => p.proposal_id === proposalId)?.status;
  }

  /** Whether a proposal the server says is settled ended with nobody asking for
   *  its note. Unknown counts as no: a stray note is better than a lost one. */
  async function settledWithoutNote(proposalId: string): Promise<boolean> {
    const status = await settledAs(proposalId);
    return status === "rejected" || status === "dismissed";
  }

  /**
   * Whether an accept was refused because the proposal is settled, or null when
   * that cannot be told. Never by the server's words. A server from before it named
   * the reason (details `already_settled`) answers as it does any bad request, so
   * there the queue tells: one it no longer holds is settled.
   */
  async function refusedAsSettled(
    err: ApiErrorResponse,
    proposalId: string,
  ): Promise<boolean | null> {
    // A 409 here is two accepts that raced.
    if (err.status === 409 || apiDetail(err, "already_settled") === true) return true;
    if (err.code !== "invalid_input") return false;
    const waiting = await isWaiting(proposalId);
    return waiting === null ? null : !waiting;
  }

  /** Remove the note a try at accepting made, unless anything has touched it since:
   *  it may hold the person's own work. Says whether it went. */
  async function dropUntouched(w: Writer, noteId: string): Promise<boolean> {
    await w.refreshNotes();
    const kept = vault.peek(noteId);
    if (!kept || kept.origin) return false;
    if (vault.metaVersionOf(noteId) !== META_VERSION_AT_CREATE) return false;
    if (!firstHeads.get(noteId)?.has((await api.notes.get(noteId)).snapshot_id)) return false;
    await w.mutate(purgePlan(noteId));
    firstHeads.delete(noteId);
    return true;
  }

  /**
   * After an undo of a new note's accept has landed: the note the accept made
   * goes too, unless anything has touched it since the accept (a save, a move,
   * the trash), which may be the person's own work. One that stays is returned,
   * so the person is told it is there. `acceptedAt` is when the accept landed,
   * as History lists it; with no time known, only a note this page made and
   * nothing has touched since goes.
   */
  async function dropAcceptedNote(
    noteId: string,
    acceptedAt: string | null,
  ): Promise<AfterUndo | null> {
    const kept = async (): Promise<AfterUndo | null> => {
      const note = vault.peek(noteId);
      const stays = note && !note.origin && note.deleted_at === null;
      return stays ? { kind: "kept", noteId, path: note.path } : null;
    };
    return (
      vault
        .writing(async (w) => {
          await w.refreshNotes();
          const note = vault.peek(noteId);
          // Not a note this accept made, or one an agent filed since.
          if (!note || note.origin || note.deleted_at !== null) return null;
          if (vault.metaVersionOf(noteId) !== META_VERSION_AT_CREATE) return kept();
          const head = await api.notes.get(noteId);
          const untouched =
            firstHeads.get(noteId)?.has(head.snapshot_id) ||
            (acceptedAt !== null && Date.parse(head.created_at) <= Date.parse(acceptedAt));
          if (!untouched) return kept();
          await w.mutate(purgePlan(noteId));
          firstHeads.delete(noteId);
          return null;
        })
        // The undo landed: a note left behind is better than an undo that reads as failed.
        .catch(kept)
    );
  }

  /**
   * After a reject or discard has landed: a note a try at accepting the proposal
   * made, and that got no answer, goes too, or agents could read text the person
   * turned down. Only one this page made and nothing has touched since: a note
   * the person has opened, typed in or moved may hold their own work, so it
   * stays. One that stays is returned, so the person is told it is there; this
   * page cannot tell an untouched one from theirs after a lock or from another tab.
   */
  async function dropUnansweredTry(proposalId: string): Promise<LeftNote | null> {
    const key = session.getKey();
    if (!key) return null;
    const noteId = await noteIdForProposal(key, proposalId);
    const left = (): LeftNote | null => {
      const kept = vault.peek(noteId);
      return kept && !kept.origin && kept.deleted_at === null ? { noteId, path: kept.path } : null;
    };
    if (!firstHeads.has(noteId) || openedMade.has(noteId)) {
      // Listed only when this page has not seen the note and the server has it:
      // an edit's id is never a note's, so most discards stop at one small read.
      if (!vault.peek(noteId)) {
        const there = await api.notes.get(noteId).then(
          () => true,
          () => false,
        );
        if (!there) return null;
        await vault.listNotes().catch(() => undefined);
      }
      return left();
    }
    return (
      vault
        .writing(async (w) => ((await dropUntouched(w, noteId)) ? null : left()))
        // The reject landed: a note left behind is better than a reject that reads as failed.
        .catch(left)
    );
  }

  /**
   * A bridge's proposal carries its path, frontmatter and summary sealed in
   * `meta`; open them into the fields the review queue reads. One that will
   * not open keeps its sealed fields and shows as unreadable.
   */
  type ProposalMeta = {
    path?: string | null;
    frontmatter?: Frontmatter;
    summary?: string | null;
    target?: string | null;
    base?: string | null;
    frontmatter_changes?: unknown;
  };

  /** A bridge proposal's sealed metadata, or null when it will not open or
   *  names a different target than the server says. The target and base
   *  travel in the clear for the server's checks; the sealed copy is what
   *  proves the agent meant this note, so a server cannot point a proposal's
   *  body at another note, a private one included. */
  function proposalMeta(
    p: Proposal,
  ): (ProposalMeta & { changes: ReadonlyArray<FrontmatterChange> }) | null {
    if (!p.seal_key || !p.meta) return null;
    try {
      const plain = vault.openShared(p.meta, adForProposalMeta(p.proposal_id), p.seal_key);
      const m = JSON.parse(textDecoder.decode(plain)) as ProposalMeta;
      if ((m.target ?? null) !== p.target_note_id) return null;
      if ((m.base ?? null) !== (p.base_snapshot_id ?? null)) return null;
      // An edit's frontmatter changes, key by key. A list that will not read is
      // a proposal that will not read: accepting the body alone would drop
      // what the agent asked without saying so.
      const changes = parseFrontmatterChanges(m.frontmatter_changes);
      if (changes === null || (changes.length > 0 && p.target_note_id === null)) return null;
      return { ...m, changes };
    } catch {
      return null;
    }
  }

  /** An edit's frontmatter changes, as its sealed metadata carries them. */
  const changesOf = (p: Proposal) => (p.seal_key ? (proposalMeta(p)?.changes ?? []) : []);

  function openProposal(p: Proposal): Proposal {
    if (p.move) {
      openedChanges.set(p.proposal_id, null);
      return moves.openRow(p);
    }
    const m = proposalMeta(p);
    openedChanges.set(
      p.proposal_id,
      m && p.target_note_id !== null && m.changes.length > 0
        ? { noteId: p.target_note_id, changes: m.changes }
        : null,
    );
    if (m === null) return p;
    return {
      ...p,
      ...(typeof m.path === "string" ? { path: m.path } : {}),
      ...(m.frontmatter && typeof m.frontmatter === "object" ? { frontmatter: m.frontmatter } : {}),
      ...(typeof m.summary === "string" ? { summary: m.summary } : {}),
      ...(m.changes.length > 0 ? { frontmatter_changes: m.changes } : {}),
    };
  }

  /**
   * Rewrite one note's frontmatter with `change`, planned against the note as
   * the server holds it: a write planned on an older copy is refused for its
   * version and planned again, so a key another device changed meanwhile is
   * seen. Nothing is written when nothing changes.
   */
  async function rewriteFrontmatter(
    noteId: string,
    change: (current: Frontmatter) => Frontmatter,
  ): Promise<void> {
    await vault.mutate((s) => {
      const current = liveNoteIn(s, noteId);
      const frontmatter = change(current.meta.frontmatter);
      if (JSON.stringify(frontmatter) === JSON.stringify(current.meta.frontmatter)) return {};
      return { notes: [{ noteId, meta: { ...current.meta, frontmatter } }] };
    });
  }

  /** The frontmatter changes an undo of `proposalId` puts back, and its note:
   *  this tab's accept's, else the proposal's own, read from History when this
   *  page has not opened it. */
  async function changesToUndo(proposalId: string): Promise<NoteChanges | null> {
    const target = acceptedTargets.get(proposalId);
    let found: NoteChanges | null | undefined;
    if (target) {
      found = { noteId: target, changes: acceptedChanges.get(proposalId) ?? [] };
    } else if (openedChanges.has(proposalId)) {
      found = openedChanges.get(proposalId);
    } else {
      const row = (await api.proposals.list("resolved")).find((p) => p.proposal_id === proposalId);
      found = row?.target_note_id ? { noteId: row.target_note_id, changes: changesOf(row) } : null;
    }
    return found && found.changes.length > 0 ? found : null;
  }

  // Declines this page has sent and not yet heard back from, so lists that run
  // together send one.
  const declining = new Map<string, Promise<boolean>>();

  /**
   * A new note an agent proposed into a private folder: declined, and
   * left out of the queue. A bridge sees no private folder outside the shared
   * ones, so a proposal into one queues, and this is where it is turned away.
   * Only a new note: an edit is to a note the agent could read.
   */
  const refusedPlace = (p: Proposal, isPrivate: (path: string) => boolean) =>
    p.target_note_id === null && !!p.seal_key && typeof p.path === "string" && isPrivate(p.path);

  /**
   * Decline it. No reason goes with it, since nothing yet reads one, and the
   * bridge learns nothing at the time. Another tab may decline it first, and its
   * refusal of this one is fine; one with no answer is tried on the next list.
   * Says whether this call declined it, so the person is told once.
   */
  function decline(proposalId: string): Promise<boolean> {
    const already = declining.get(proposalId);
    if (already) return already.then(() => false);
    const sent = proposals
      .reject(proposalId)
      .then(
        () => true,
        () => false,
      )
      .finally(() => declining.delete(proposalId));
    declining.set(proposalId, sent);
    return sent;
  }

  const declinedListeners = new Set<(declined: ReadonlyArray<DeclinedProposal>) => void>();

  const proposals = {
    async list(status: "pending" | "resolved") {
      // Documents first: a list of them newer than the rows could call a row behind
      // that was settled and rotated past since. They are current as of the last
      // change the event stream announced, so for a moment after another device's
      // rotation a row kept behind can show as not. An accept asks again inside the
      // lock, on a fresh read.
      if (status === "pending") await vault.sharingBlocked();
      // From the same documents, read before the rows like the check below.
      const isPrivate = vault.privateFolderHolds();
      // Whether a proposal is behind is this page's word, and never the server's.
      const read = await api.proposals.list(status);
      // A move is shown against where its note is now.
      if (read.some((p) => p.move && !vault.peek(p.target_note_id ?? ""))) {
        await vault.listNotes();
      }
      const rows = read.map(({ kept_behind: _, moving: _moving, lands_as: _as, ...row }) =>
        openProposal(row),
      );
      if (status !== "pending") return rows;
      // A proposal that was waiting before the rules last changed may have come
      // before its folder went private: it stays, marked, and the person decides.
      // Unknown counts as before.
      const rulesAt = vault.rulesChangedAt();
      const cameAfter = (p: Proposal) =>
        rulesAt !== null && Date.parse(p.created_at) > Date.parse(rulesAt);
      const key = session.getKey();
      const shown: Proposal[] = [];
      const refused: Proposal[] = [];
      for (const p of rows) {
        const privateNow = refusedPlace(p, isPrivate);
        if (privateNow && cameAfter(p)) {
          refused.push(p);
          continue;
        }
        const marked = {
          ...p,
          ...(privateNow ? { private_now: true as const } : {}),
          ...(key && p.target_note_id === null
            ? { lands_as: await noteIdForProposal(key, p.proposal_id) }
            : {}),
        };
        shown.push(
          vault.keptBehind(p) === "yes" ? { ...marked, kept_behind: true as const } : marked,
        );
      }
      // After the check above: a decline can read the vault again.
      const sent = await Promise.all(refused.map((p) => decline(p.proposal_id)));
      const declined = refused.flatMap((p, i) =>
        sent[i] ? [{ proposalId: p.proposal_id, path: p.path ?? "", bridgeId: p.pairing_id }] : [],
      );
      if (declined.length > 0) for (const listener of declinedListeners) listener(declined);
      return shown;
    },
    // The reason stays client-side: sending it would mean sealing a field no
    // surface reads yet.
    reject: async (proposalId: string) => {
      const row = await api.proposals.reject(proposalId, {});
      await dropUnansweredTry(proposalId);
      return row;
    },
    dismiss: async (proposalId: string) => {
      try {
        await api.proposals.dismiss(proposalId);
      } catch (err) {
        throw await saidIfGone(err, proposalId);
      }
      return dropUnansweredTry(proposalId);
    },
    undo: async (proposalId: string, onLinksLeft?: () => void): Promise<AfterUndo | null> => {
      const row = (await listed("resolved"))?.find((p) => p.proposal_id === proposalId);
      if (row?.move && row.status === "accepted") {
        const older = proposals.cannotUndo(row);
        if (older) throw personRefusal(older);
        return moves.undo(row, onLinksLeft);
      }
      // Read while it is still settled: the undo puts it back in the queue.
      const fm = await changesToUndo(proposalId);
      const target = acceptedTargets.get(proposalId);
      // Not an edit this tab accepted: it may be a new note's, whose accept
      // recorded the agent as the note's origin. Naming the note takes that off
      // again, so a later accept can use the note. The server ignores it for an
      // edit (one accepted before a reload or in another tab).
      const key = session.getKey();
      const made = target === undefined && key ? await noteIdForProposal(key, proposalId) : null;
      try {
        await api.proposals.undo(proposalId, made ? { note_id: made } : undefined);
      } catch (err) {
        // The server's words are not the person's: say why in theirs.
        if (!(err instanceof ApiErrorResponse)) throw err;
        if (err.code === "not_found") throw personRefusal(UNDO_GONE);
        if (err.code !== "invalid_input") throw err;
        throw personRefusal(row && proposals.cannotUndo(row) ? UNDO_OLDER_KEY : UNDO_REFUSED);
      }
      // The head went back to an earlier snapshot this tab has no id for.
      acceptedTargets.delete(proposalId);
      acceptedChanges.delete(proposalId);
      if (target) vault.setHead(target, null);
      else bodies.clear();
      // The keys the edit changed go back too, each only while it still holds
      // the agent's value: one the person changed since is theirs.
      if (fm) {
        try {
          await rewriteFrontmatter(fm.noteId, (current) =>
            revertFrontmatterChanges(current, fm.changes),
          );
        } catch {
          throw new Error(
            "Undone, but the properties could not be put back. Open the note to set them again.",
          );
        }
      }
      // A new note's accept made the note: it goes with the accept.
      return made && row?.status === "accepted" && row.target_note_id === null
        ? dropAcceptedNote(made, row.resolved_at)
        : null;
    },
    onDeclined(listener: (declined: ReadonlyArray<DeclinedProposal>) => void) {
      declinedListeners.add(listener);
      return () => {
        declinedListeners.delete(listener);
      };
    },
    reviewMove: moves.review,
    cannotUndo: (p: Proposal) =>
      p.seal_key && p.seal_key < vault.gate.version() ? UNDO_OLDER_KEY : null,

    async readBody(proposal: Proposal): Promise<ProposalBodyResult> {
      const ad = adForProposal(proposal.proposal_id, proposal.pairing_id);
      // A bridge's proposal whose sealed target disagrees with the server's is
      // shown as unreadable, so it can never be accepted onto the wrong note.
      const opens = proposal.move ? moves.openMove(proposal) : proposalMeta(proposal);
      if ((proposal.seal_key || proposal.move) && opens === null) {
        return { decryptError: "ad_mismatch" };
      }
      try {
        // A bridge seals under the shared key version it held.
        const plain = proposal.seal_key
          ? vault.openShared(proposal.body_ciphertext, ad, proposal.seal_key)
          : decryptEnvelope(proposal.body_ciphertext, requireKey(), ad);
        return { body: textDecoder.decode(plain) };
      } catch (err) {
        if (err instanceof EnvelopeError) return { decryptError: err.code };
        return { decryptError: "decrypt_failed" };
      }
    },

    async accept(
      item: DecryptedProposal,
      opts?: {
        frontmatter?: Record<string, unknown>;
        path?: string;
        body?: string;
        base?: string;
        onLinksLeft?: () => void;
      },
    ): Promise<string> {
      if (item.body === null) {
        throw new Error("Proposal body could not be decrypted — cannot accept.");
      }
      const { proposal } = item;
      if (proposal.move) return moves.accept(proposal, opts?.path, opts?.onLinksLeft);
      const body = opts?.body ?? item.body;
      const contentKey = requireKey();

      if (proposal.target_note_id !== null) {
        // Edit: seal both a `replace_body` op (audit/undo, under the op AD) and
        // a materialised head snapshot (so the next read reflects the edit) —
        // the server cannot re-key op ciphertext under end-to-end encryption.
        const targetId = proposal.target_note_id;
        const opCiphertext = encryptEnvelope(
          textEncoder.encode(body),
          contentKey,
          adForOpUnderProposal(proposal.proposal_id),
        );
        await vault.writing(async (w) => {
          // Sealed with no read of the note first. If it was re-sealed since,
          // the server refuses. Its key is not used: the retry reads the notes
          // and documents again, and this sends once more only if the gate's
          // answer moved.
          let sent: number | null = null;
          const head = await w.retry(async () => {
            await refuseKeptBehind(proposal);
            const under =
              sent === null
                ? vault.gate.body(targetId, "accept")
                : vault.gate.bodyAgain(targetId, "accept", sent);
            const { snapshotId, ciphertext, sealKey } = sealSnapshot(
              targetId,
              body,
              under,
              "accept",
            );
            sent = sealKey;
            try {
              await api.proposals.accept(proposal.proposal_id, {
                ...(opts?.base ? { base_snapshot_id: opts.base } : {}),
                edited_ops: [
                  {
                    kind: "replace_body",
                    payload_ciphertext: opCiphertext,
                    nonce: "",
                    associated_data: "",
                  },
                ],
                materialized_snapshot: {
                  snapshot_id: snapshotId,
                  payload: ciphertext,
                  seal_key: sealKey,
                },
              });
            } catch (err) {
              throw await saidIfGone(err, proposal.proposal_id);
            }
            return { snapshotId, sealKey };
          }, wasResealed);
          // This tab wrote the new head. Its body is read fresh next time (the
          // editor needs the server's op count with it); naming the head here
          // keeps a read that started before the accept from passing as current.
          vault.setHead(targetId, head.snapshotId);
          vault.gate.wrote(targetId, head.sealKey);
          bodies.delete(targetId);
          acceptedTargets.set(proposal.proposal_id, targetId);
        });
        // The reviewer's frontmatter, when the rail was shown, lands on the
        // target note; the path of an edit belongs to the note.
        // The accept has committed by now, so a failure here must not read as
        // a failed accept: retrying would hit a proposal that is no longer
        // pending. Say what actually happened instead.
        // The agent's own changes land key by key on the note as it is now,
        // never over a key the person changed after the agent read it. An edit
        // that carries none writes no frontmatter at all.
        const changes = opts?.frontmatter ? [] : changesOf(proposal);
        try {
          if (opts?.frontmatter) {
            await updateMeta(targetId, { frontmatter: opts.frontmatter });
          } else if (changes.length > 0) {
            let written: ReadonlyArray<FrontmatterChange> = [];
            await rewriteFrontmatter(targetId, (current) => {
              const result = applyFrontmatterChanges(current, changes);
              written = result.written;
              return result.frontmatter;
            });
            acceptedChanges.set(proposal.proposal_id, written);
          }
        } catch {
          throw new Error(
            "Accepted, but the property changes could not be saved. Open the note to set them again.",
          );
        }
        return targetId;
      }

      // New note: mint ids so the AD can be formed before create, then seal
      // the body and metadata, create, and accept, rolling the note back if
      // the accept fails.
      // The review rail's form values are the same shape the note stores;
      // the gateway types them loosely because the rail is type-agnostic.
      const frontmatter = (opts?.frontmatter as Frontmatter | undefined) ?? proposal.frontmatter;
      const path = opts?.path ?? proposal.path ?? null;
      const meta = { path, frontmatter: frontmatter ?? {}, structure: null };
      const noteId = await noteIdForProposal(contentKey, proposal.proposal_id);
      return vault.writing(async (w) => {
        await refuseKeptBehind(proposal);
        // One note for one proposal, whichever tab or try gets here, so an accept
        // that got no answer is tried again on the note it made.
        await w.refreshNotes();
        let made = false;
        // The agent named it, so its name is checked as a person's is, and the
        // path against the notes as they are now: the server cannot read paths.
        if (path !== null) {
          const refused = pathRefusal(vault.peekAll(), noteId, path);
          if (refused) throw acceptRefused(refused);
        }
        if (!vault.peek(noteId)) {
          // The row went missing. Making it again would seal past G3.
          if (vault.gate.isQuarantined(noteId)) {
            throw acceptRefused(
              "This proposal's note could not be opened on this device earlier, so it is not made again from here. Nothing was accepted.",
            );
          }
          try {
            await createHeld(w, noteId, body, meta, (head) => {
              firstHeads.set(noteId, (firstHeads.get(noteId) ?? new Set()).add(head));
            });
            made = true;
          } catch (err) {
            if (!isApiStatus(err, 409)) throw err;
            // Refused for its id: an earlier create landed after all.
            await w.refreshNotes();
            if (!vault.peek(noteId)) {
              if (err.details) throw err;
              throw acceptRefused(
                "A note for this proposal exists, but it could not be read. Nothing was accepted. Try again.",
              );
            }
          }
        }
        const kept = made ? null : vault.peek(noteId);
        // The id can be seen once the first try's note is shared, and freed by a
        // purge: a bridge can then file its own note under it. Refused before the
        // accept, which could not be taken back. An earlier try's accept that
        // landed with no answer has given the note an origin too, its agent's:
        // that proposal is settled, and is said to be. So is one in neither
        // list: the server deletes a settled one in time.
        if (kept?.origin) {
          const id = proposal.proposal_id;
          const status = await settledAs(id);
          if (status === "accepted" || (!status && (await isWaiting(id)) === false)) {
            throw acceptRefused(ALREADY_SETTLED);
          }
          throw acceptRefused(
            "A note under this proposal's id was not made here, so nothing was accepted.",
          );
        }
        if (kept?.unreadable) throw bodyRefusal({ code: "quarantined" }, "accept");
        try {
          // Names the note, so the server records the proposal's agent as its origin.
          await api.proposals.accept(proposal.proposal_id, { note_id: noteId });
        } catch (err) {
          // With no answer, or a gateway's, the accept may still land, and a stray
          // note is better than an accepted proposal with none. A refusal takes back
          // a note made for this try, unless the proposal is settled, or may be:
          // another device may have accepted it onto this very note. It may have
          // undone that since, so a note touched meanwhile stays too.
          if (!wasRefused(err)) throw err;
          const id = proposal.proposal_id;
          const settled = await refusedAsSettled(err, id);
          if (made && (settled === false || (settled && (await settledWithoutNote(id))))) {
            await dropUntouched(w, noteId).catch(() => undefined);
          }
          if (!settled) throw await saidIfGone(err, id);
          throw acceptRefused(ALREADY_SETTLED);
        }
        // Made where no rule covers it, it takes the default level, as any new note.
        // Only the note: a folder rule here would let the agent that proposed it
        // land later writes in a folder it named, at a level it never asked for.
        const stampWhereItIs = async () => {
          const at = vault.peek(noteId)?.path ?? null;
          if (at !== null) {
            await stampMade(w, { path: at, kind: "file" }, noteId, { noteOnly: true });
          }
        };
        if (made) {
          await stampWhereItIs();
          return noteId;
        }
        let settledKept: Awaited<ReturnType<typeof settleKept>>;
        try {
          settledKept = await settleKept(w, noteId, meta, body);
        } catch {
          throw new Error(
            "Accepted, but your changes could not be saved. Open the note to set them again.",
          );
        }
        await stampWhereItIs();
        if (settledKept === "moved only") {
          throw new Error(
            "Accepted. The note moved where you asked, but its text was changed in the meantime, so the text here was not applied. Open the note to make that change.",
          );
        }
        if (settledKept === "as it was") {
          throw new Error(
            "Accepted. This note was changed since an earlier try or could not be read, so it stays as it is and the changes here were not applied. Open the note to make them.",
          );
        }
        return noteId;
      });
    },
  } satisfies Transport["proposals"];

  return proposals;
}
