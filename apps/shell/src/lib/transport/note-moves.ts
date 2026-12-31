/**
 * An agent's proposals to move or rename a note: opening them, what accepting one
 * would do, and accepting and undoing it. Every one waits for the person.
 *
 * The server knows only that a proposal is a move. What it is between comes from
 * the bridge, sealed, and is treated as hostile: only this file decides where a
 * note goes, from the rules and notes as they are under the account's lock. The
 * note, the links to it in other notes, the rules and the proposal change in one
 * batch, which the server takes whole or not at all, so two tabs cannot apply one
 * move twice and a try that stopped half way did nothing.
 */

import { ApiErrorResponse, apiDetail, personRefusal } from "@/lib/api/errors";
import type { Access, MoveSettle, Proposal } from "@/lib/api/types";
import {
  adForMoveMeta,
  adForMoveUndo,
  adForProposal,
  decryptEnvelope,
  encryptEnvelope,
} from "@/lib/crypto";
import { PlanError } from "@/lib/folders/plan";
import { resolveAccess, resolveNote, rulesFrom } from "@/lib/folders/sharing";
import { displayNameFromPath } from "@/lib/notes/display-name";
import { nameRefusal, pathRefusal } from "@/lib/notes/links";
import { agentsMayMoveTo, planNoteMove } from "@/lib/notes/move-note";
import { leafName } from "@/lib/notes/paths";
import { pathError } from "@/lib/notes/validate";
import type { KeySession, SealedVault } from "./context";
import { ALREADY_SETTLED, PROPOSAL_GONE, UNDO_REFUSED } from "./errors";
import {
  type MovingPlan,
  type NoteWrites,
  newMoveTrack,
  patchMeta,
  planNotes,
} from "./note-writes";
import type { OpenNote, VaultState } from "./sealed-vault";
import type { AfterUndo, MoveReview } from "./types";

const textDecoder = new TextDecoder();

/** The longest summary shown: one line on why. */
const MAX_SUMMARY_CHARS = 1_000;

const UNREADABLE = "This move could not be read, so it can't be accepted. Discard it instead.";
const OLDER_KEY =
  "This move was proposed under an older key than your notes use now, so it can't be accepted. Discard it, and ask the agent to propose it again.";
const IN_TRASH =
  "This note is in the trash, so it can't be moved. Restore it first, or discard this proposal.";
const NOTE_UNREADABLE = "This note could not be opened on this device, so it can't be moved here.";
const NOT_FOR_AGENTS =
  "Agents can't use this folder now, so this move can't be accepted as proposed. Pick another place, or discard it.";
const ALREADY_THERE = "The note is already there. Pick another place, or discard this proposal.";
const UNDO_UNREADABLE =
  "It can't be undone here: where the note was could not be read. Move the note back yourself.";
const UNDO_MOVED_SINCE =
  "It can't be undone any more: the note has been moved again or is in the trash. Move the note yourself instead.";

/** The paths a move is between. */
type Paths = { readonly from: string | null; readonly to: string };

type OpenedMove = Paths & { readonly summary: string | null };

/** What an accept seals for its undo: the paths, what the note was called with no
 *  path, and the level it had. */
type UndoRecord = Paths & { readonly name: string | null; readonly access: Access };

/** A path as an existing note can have it, or none. Older notes may hold C1
 *  characters, which no new path may. */
const isWhere = (v: unknown): v is string | null =>
  v === null || (typeof v === "string" && pathError(v, { allowC1: true }) === null);

/** A path a note may be given. */
const isDestination = (v: unknown): v is string =>
  typeof v === "string" && pathError(v) === null && nameRefusal(leafName(v)) === null;

interface NoteMovesContext {
  readonly vault: SealedVault;
  readonly session: Pick<KeySession, "requireKey">;
  readonly writes: Pick<NoteWrites, "movingPlan" | "textsLanded" | "linksFollowing">;
  /** The error to show for a refusal: one that says the proposal is gone, if so. */
  readonly saidIfGone: (err: unknown, proposalId: string) => Promise<unknown>;
  /** The server's rows, still sealed, or null when they did not load. */
  readonly listed: (status: "pending" | "resolved") => Promise<ReadonlyArray<Proposal> | null>;
  /** Whether the server answered, so the write did not land. */
  readonly wasRefused: (err: unknown) => err is ApiErrorResponse;
}

export type NoteMoves = ReturnType<typeof createNoteMoves>;

export function createNoteMoves({
  vault,
  session,
  writes,
  saidIfGone,
  listed,
  wasRefused,
}: NoteMovesContext) {
  const { movingPlan, textsLanded, linksFollowing } = writes;

  /** What a bridge sealed for a move, or null when it will not open, names
   *  another note than the server says, or is no move that could be made. */
  function openMove(p: Proposal): OpenedMove | null {
    if (!p.move || !p.seal_key || !p.meta || p.target_note_id === null) return null;
    try {
      const plain = vault.openShared(p.meta, adForMoveMeta(p.proposal_id), p.seal_key);
      const m = JSON.parse(textDecoder.decode(plain)) as Record<string, unknown>;
      if (m.v !== 1 || m.target !== p.target_note_id) return null;
      if ((m.base ?? null) !== (p.base_snapshot_id ?? null)) return null;
      const { from, to, summary } = m;
      if (!isWhere(from) || !isDestination(to)) return null;
      return {
        from,
        to,
        summary: typeof summary === "string" ? summary.slice(0, MAX_SUMMARY_CHARS) : null,
      };
    } catch {
      return null;
    }
  }

  /** What the browser that accepted a move sealed for its undo, or null when that
   *  will not open. */
  function openUndo(p: Proposal): UndoRecord | null {
    if (!p.move?.undo_meta) return null;
    try {
      const ad = adForMoveUndo(p.proposal_id);
      const plain = decryptEnvelope(p.move.undo_meta, session.requireKey(), ad);
      const { from, to, name, access } = JSON.parse(textDecoder.decode(plain)) as Record<
        string,
        unknown
      >;
      if (!isWhere(from) || !isWhere(to) || to === null) return null;
      return {
        from,
        to,
        name: typeof name === "string" ? name : null,
        access: access === "shared" || access === "trusted" ? access : "private",
      };
    } catch {
      return null;
    }
  }

  /** Where the note of a move is and what it is called, as this device has it; null
   *  for one it does not have, or cannot open. */
  function placeOf(p: Proposal): Pick<UndoRecord, "from" | "name"> | null {
    const note = vault.peekState().notes.get(p.target_note_id ?? "");
    if (!note || note.undecodable) return null;
    return { from: note.meta.path, name: note.meta.unfiled_name ?? null };
  }

  /** The row as the review surfaces read it: where the note is comes from this
   *  device, or from what the browser that accepted the move sealed, and never from
   *  the bridge. An accepted one shows where the note went, which the person may have
   *  changed. One waiting says when the agent gave another place for the note. */
  function openRow({ moving: _, hints: _hints, path: _path, ...p }: Proposal): Proposal {
    const opened = openMove(p);
    if (!opened) return p;
    const made = p.status === "accepted" ? openUndo(p) : null;
    // One accepted has moved since: where the note is now is not where it was.
    const place = p.status === "accepted" ? made : placeOf(p);
    const name = place && (displayNameFromPath(place.from) ?? place.name);
    const stale = p.status === "pending" && place !== null && place.from !== opened.from;
    return {
      ...p,
      moving: {
        ...(place ? { from: place.from } : {}),
        to: (made ?? opened).to,
        ...(name ? { name } : {}),
      },
      ...(place?.from ? { path: place.from } : {}),
      ...(opened.summary !== null ? { summary: opened.summary } : {}),
      ...(stale
        ? {
            hints: [
              {
                kind: "stale_read" as const,
                note_id: p.target_note_id ?? "",
                note_path: opened.from ?? "",
                now_at: place.from,
              },
            ],
          }
        : {}),
    };
  }

  /** The note a move is of, as a plan finds it. */
  function movable(s: VaultState, p: Proposal): OpenNote {
    const note = s.notes.get(p.target_note_id ?? "");
    if (!note) throw new PlanError("not_found", "note not found");
    if (note.record.deleted_at !== null) throw new PlanError("invalid", IN_TRASH);
    if (note.undecodable || note.unopened) throw new PlanError("invalid", NOTE_UNREADABLE);
    return note;
  }

  /** `movable`, moved to `to`: refused where a person's own move would be, and where
   *  its name could not be linked to. `back`: where an undo puts it back, which it was
   *  called before, whatever a note may be called now. */
  function planMove(s: VaultState, p: Proposal, to: string | null, back?: UndoRecord) {
    const note = movable(s, p);
    const refused = to === null || back ? null : nameRefusal(leafName(to));
    if (refused) throw new PlanError("invalid", refused);
    const noteId = note.record.note_id;
    const had = back !== undefined;
    const { rules, effect } = planNoteMove(
      { notes: planNotes(s), rules: s.rules },
      noteId,
      note.meta.path,
      to,
      { had },
    );
    const moved = patchMeta(note.meta, { path: to });
    const meta = to === null && back?.name ? { ...moved, unfiled_name: back.name } : moved;
    const plan: MovingPlan = { notes: [{ noteId, meta, ...(had ? { had } : {}) }], rules };
    return { note, rules, effect, plan };
  }

  /**
   * Why a move cannot be accepted for how it is sealed, or null. A bridge
   * disconnected since holds the older key, so with the server's help it could have
   * written what is under it. That goes for a move that was waiting when the key
   * changed too, and is told from the key alone: a body that does not open must not
   * hide it.
   */
  function sealRefusal(p: Proposal): string | null {
    const key = p.seal_key ?? 0;
    if (key < vault.gate.version()) return OLDER_KEY;
    try {
      vault.openShared(p.body_ciphertext, adForProposal(p.proposal_id, p.pairing_id), key);
      return null;
    } catch {
      return UNREADABLE;
    }
  }

  /** A move the person accepts: to where the agent asked, only while agents may
   *  still put a note there, or anywhere the person chose instead. */
  function planAccept(s: VaultState, p: Proposal, opened: OpenedMove, to: string) {
    const refused = sealRefusal(p);
    if (refused) throw new PlanError("invalid", refused);
    if (movable(s, p).meta.path === to) throw new PlanError("invalid", ALREADY_THERE);
    const refusedThere = pathRefusal(planNotes(s), p.target_note_id ?? "", to);
    if (refusedThere) throw new PlanError("invalid", refusedThere);
    if (to === opened.to && !agentsMayMoveTo(to, s.rules)) {
      throw new PlanError("invalid", NOT_FOR_AGENTS);
    }
    return planMove(s, p, to);
  }

  /**
   * Send one batch that moves a note and settles its proposal. With no answer it may
   * still have landed: `landed` says from the server's own list whether it did, and
   * this page then takes it as it would have. A refusal, or no telling, is thrown.
   * `onLinksLeft` is called when some link did not follow.
   */
  async function send(
    plan: (s: VaultState) => MovingPlan,
    landed: () => Promise<boolean>,
    onLinksLeft?: () => void,
  ): Promise<void> {
    const track = newMoveTrack();
    try {
      await vault.mutate(movingPlan(plan, track), { fresh: true });
    } catch (err) {
      const answered = wasRefused(err) || track.move === null;
      if (answered || !(await landed().catch(() => false))) throw err;
      await vault.listNotes().catch(() => undefined);
      textsLanded(track);
    }
    if (track.left) onLinksLeft?.();
  }

  const settling = (plan: MovingPlan, note: OpenNote, move: MoveSettle): MovingPlan => ({
    ...plan,
    rest: { settle: { noteId: note.record.note_id, move } },
  });

  const rowOf = async (status: "pending" | "resolved", proposalId: string) =>
    (await listed(status))?.find((r) => r.proposal_id === proposalId);

  const isSettled = (err: unknown) => apiDetail(err, "already_settled") === true;

  /** Accept a move, to `to` or to where the agent asked. Returns the note's id. */
  async function accept(p: Proposal, to?: string, onLinksLeft?: () => void): Promise<string> {
    const opened = openMove(p);
    if (!opened || p.target_note_id === null) throw personRefusal(UNREADABLE);
    let undoMeta = "";
    try {
      await send(
        (s) => {
          const { note, plan } = planAccept(s, p, opened, to ?? opened.to);
          const { path: from, unfiled_name: name = null } = note.meta;
          const { access } = note.record;
          const record = { v: 1, from, to: plan.notes[0]?.meta?.path, name, access };
          const ad = adForMoveUndo(p.proposal_id);
          undoMeta = encryptEnvelope(JSON.stringify(record), session.requireKey(), ad);
          return settling(plan, note, {
            accept: { proposal_id: p.proposal_id, undo_meta: undoMeta },
          });
        },
        // Sealed afresh each time, so only this very accept has it.
        async () => (await rowOf("resolved", p.proposal_id))?.move?.undo_meta === undoMeta,
        onLinksLeft,
      );
    } catch (err) {
      if (isSettled(err)) throw personRefusal(ALREADY_SETTLED);
      throw await saidIfGone(err, p.proposal_id);
    }
    return p.target_note_id;
  }

  /**
   * Take back an accepted move, `row` as History lists it: the note goes back to
   * where it was, and the links to it with it. It moves as a person's move does, so
   * a note the accept made private stays private there: opening it to agents again is
   * the person's to choose, and what this returns tells them so.
   */
  async function undo(row: Proposal, onLinksLeft?: () => void): Promise<AfterUndo | null> {
    const was = openUndo(row);
    const resolvedAt = row.resolved_at;
    const noteId = row.target_note_id;
    if (!was || resolvedAt === null || noteId === null) throw personRefusal(UNDO_UNREADABLE);
    const settle = { undo: { proposal_id: row.proposal_id, resolved_at: resolvedAt } };
    try {
      await send(
        (s) => {
          const note = s.notes.get(noteId);
          if (!note || note.record.deleted_at !== null || note.meta.path !== was.to) {
            throw new PlanError("invalid", UNDO_MOVED_SINCE);
          }
          const planned = planMove(s, row, was.from, was);
          return settling(planned.plan, note, settle);
        },
        async () => (await rowOf("pending", row.proposal_id)) !== undefined,
        onLinksLeft,
      );
    } catch (err) {
      // The server's own words are not for the person; this page's are.
      const serverSays = err instanceof ApiErrorResponse && !err.forPerson;
      if (serverSays && err.code === "invalid_input") throw personRefusal(UNDO_REFUSED);
      throw err;
    }
    const now = vault.peekState().notes.get(noteId)?.record.access;
    const narrowed = was.access !== "private" && now === "private";
    return narrowed ? { kind: "still-private", noteId, path: was.from } : null;
  }

  /** What accepting it would do, to `to` or to where the agent asked. */
  async function review(p: Proposal, to?: string): Promise<MoveReview> {
    const opened = openMove(p);
    if (!opened) throw personRefusal(UNREADABLE);
    if (!vault.peek(p.target_note_id ?? "")) await vault.listNotes();
    const s = vault.peekState();
    const wanted = to ?? opened.to;
    const from = s.notes.get(p.target_note_id ?? "")?.meta.path ?? null;
    const samePath = s.samePaths.get(p.target_note_id ?? "");
    const before = resolveNote({ path: from, same_path: samePath }, rulesFrom(s.rules));
    try {
      const { note, rules, effect, plan } = planAccept(s, p, opened, wanted);
      const { links, complete, agentsRead } = await linksFollowing(s, note.record.note_id, plan);
      const after = resolveAccess(wanted, rulesFrom(rules));
      return {
        from,
        to: wanted,
        refused: null,
        effect,
        before,
        after,
        links,
        linksComplete: complete,
        namedToAgents:
          after === "private" &&
          agentsRead &&
          leafName(wanted) !== (displayNameFromPath(from) ?? note.meta.unfiled_name),
      };
    } catch (err) {
      if (!(err instanceof PlanError)) throw err;
      return {
        from,
        to: wanted,
        refused: err.code === "not_found" ? PROPOSAL_GONE : err.message,
        effect: null,
        before,
        after: before,
        links: 0,
        linksComplete: true,
        namedToAgents: false,
      };
    }
  }

  return { openMove, openRow, accept, undo, review };
}
