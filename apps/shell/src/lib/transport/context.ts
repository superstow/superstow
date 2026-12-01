/**
 * What the HTTP transport's gateways share with its root (`http.ts`): the key,
 * reached only through the root's functions, and what one unlocked session
 * has learned. The root creates both, and clears every one of the session's
 * caches on lock and on unlock (`resetSessionState`). Each gateway is handed
 * the parts it uses.
 */

import type { createApiClient } from "@/lib/api/client";
import type { FrontmatterChange } from "@/lib/api/types";
import type { createSealedVault } from "./sealed-vault";
import type { DecryptedSnapshot } from "./types";

export type ApiClient = ReturnType<typeof createApiClient>;

export type SealedVault = ReturnType<typeof createSealedVault>;

/** The unlocked content key as the gateways reach it. They never hold it. */
export interface KeySession {
  /** The key, or null while locked. */
  readonly getKey: () => Uint8Array | null;
  /** The key; throws `TransportLockedError` while locked. */
  readonly requireKey: () => Uint8Array;
  /** Whose key it is, or null while locked. */
  readonly getAccountId: () => string | null;
}

export type NoteChanges = { noteId: string; changes: ReadonlyArray<FrontmatterChange> };

/** What one unlocked session has learned. Kept in memory only. */
export interface SessionState {
  // Opened bodies, for this session only: kept in memory, dropped on lock,
  // never written anywhere. Each is kept with the snapshot it was read from,
  // and served only while that snapshot is still the note's head as the vault
  // last listed it (`vault.headOf`), so a note another tab or device changed
  // is read again rather than shown as it was. `null`: it would not open.
  readonly bodies: Map<
    string,
    { readonly snapshotId: string; readonly snap: DecryptedSnapshot | null }
  >;
  // The target of each edit this tab accepted, so an undo knows which note's
  // head it moved back.
  readonly acceptedTargets: Map<string, string>;
  // The frontmatter changes each edit this page opened carries, with its note
  // (null: one that carries none), and of an edit this tab accepted, the ones
  // that changed the note: what an undo puts back. Both by proposal id.
  readonly openedChanges: Map<string, NoteChanges | null>;
  readonly acceptedChanges: Map<string, ReadonlyArray<FrontmatterChange>>;
  // The heads tries at a new-note accept sealed, by note: what `settleKept` asks is
  // whether the note still has one. Every try's, since one with no answer may be the
  // one that lands. Only a try in this page knows; after a lock the note counts as
  // changed, which leaves it as it is and says so.
  readonly firstHeads: Map<string, Set<string>>;
  // Those of them the person opened here: one may hold typing not saved yet.
  readonly openedMade: Set<string>;
  // The lowest key each head this page read or wrote was under, by snapshot id: an
  // unsaved edit put back names the head it was typed on (`typedOn`).
  readonly headKeys: Map<string, number>;
  // Pins an approve left on because it may land yet, by the request they were
  // for: a deny of that request takes them back.
  readonly unanswered: Map<string, string[]>;
  /** The account's paid time as last read (see `paidNow`). */
  paidRead: { readonly at: number; readonly paid: Promise<boolean> } | null;
  /** The warm-up running now, if any (see `warm`). */
  warming: Promise<void> | null;
}

export function createSessionState(): SessionState {
  return {
    bodies: new Map(),
    acceptedTargets: new Map(),
    openedChanges: new Map(),
    acceptedChanges: new Map(),
    firstHeads: new Map(),
    openedMade: new Set(),
    headKeys: new Map(),
    unanswered: new Map(),
    paidRead: null,
    warming: null,
  };
}

/** Forget everything a session learned: on lock, and on an unlock, which starts a
 *  new session even over an open one. */
export function resetSessionState(state: SessionState): void {
  state.bodies.clear();
  state.acceptedTargets.clear();
  state.openedChanges.clear();
  state.acceptedChanges.clear();
  state.firstHeads.clear();
  state.openedMade.clear();
  state.headKeys.clear();
  state.unanswered.clear();
  state.paidRead = null;
  state.warming = null;
}
