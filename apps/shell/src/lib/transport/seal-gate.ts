/**
 * The one place the browser decides which key a note's body or metadata is
 * sealed under, and whether a bridge may be given a key.
 *
 * It holds no key and makes no request. It answers synchronously from what
 * this device observed itself, and it never uses a key the server names: a row's
 * `seal_key` counts only once that row's metadata opened under it, and a body's
 * only once the body opened. What it must not forget is a mirror of the device
 * record (`device-record.ts`): `sealed-vault.ts` reads and writes that around it.
 *
 * | Rule | Applies to | Condition | Answer |
 * | --- | --- | --- | --- |
 * | G1 | every seal | the level is private, or the note was last seen under key 0 | key 0 |
 * | G2 | every shared seal, wrap, shared rules | a rotation is owed | `rotate_first` |
 * | G3 | a shared seal of a note | the page could not open the note | `quarantined`; a raise of one on key 0 only by the rule that decides it |
 * | G4 | every shared seal | always | `version()`, or one above it for a rotation |
 * | G5 | a body save | the body was read under a key below `version()` | `stale_key` |
 * | G6 | a body save or accept | last seen = the lower of listing and body read; null metadata is 0 | see G1 |
 * | G7 | a raise, or key 0 to a shared key | the person shared, moved, restored or created it | allowed under G2 to G4 |
 * | G8 | a raise, or key 0 to a shared key | anything automatic, or confirming a bridge's note | `would_share` |
 * | G9 | a write to a note last seen under key 0 that a listing now names on a shared key | the path this device last wrote it at under key 0 is shared under rules that passed the mark | allowed; else it stays on key 0, and the server's refusal becomes `would_share` |
 * | G10 | a metadata seal on a shared row | the row is under a key below `version()` | `stale_key` |
 * | G11 | a raise of a note the person made private (`kept_private`) | anything but the level they set on that note | `would_share`, whatever the rules say |
 * | W1 | a wrap for a bridge being approved | a rotation is owed | `rotate_first` |
 * | W2 | any wrap | the pin's bridge was revoked here | left out of the wrap, whatever the server lists |
 * | W4 | an approve | the key is pinned to another bridge still connected | refused (`pin` in `sealed-vault.ts`) |
 * | W5 | a Disconnect | from the click, whatever the server answers | no wrap for its key; once its write holds the lock, nothing new under a shared key until a DELETE is seen to land (see `pendingRevokes`) |
 * | W6 | a revoke | always | belongs to the account it started for |
 * | O1 | a read of the documents | below a mark, or the bridges document behind the key | `older_key` for shared seals, wraps and sharing edits, until a read passes. Private work runs |
 * | O2 | a lock | always | keep everything in the device record; drop what the next listing and read show again |
 * | O3 | a rotation landed | always | floor = v, owed cleared |
 * | Q | a note whose head or metadata this page could not open | it stays at its level and key, until the rule the person sets that decides it | G3 applies |
 * | R | no device record, or one that will not open or be written | always | `no_record` for shared seals, wraps and sharing edits. Private work runs |
 */

import type { Access } from "@/lib/api/types";
import {
  type BridgePin,
  DEFAULT_RULES_SETTINGS,
  type VaultDocName,
} from "@/lib/folders/vault-docs";
import { type DeviceRecord, EMPTY_RECORD, mergeRecords, type RevokeMarks } from "./device-record";

export type Refusal =
  /** A rotation is owed: rotate, then ask again. */
  | { readonly code: "rotate_first" }
  /** This page could not open the note, so nothing new is written to it. */
  | { readonly code: "quarantined" }
  /** Read under an older key than `current`: read it again. */
  | { readonly code: "stale_key"; readonly current: number }
  /** The server is behind what this device has seen for the account. */
  | { readonly code: "older_key"; readonly floor: number }
  /** This device cannot keep its record, so nothing new is shared from it. */
  | { readonly code: "no_record" }
  /** A document this device has a mark for will not open. */
  | { readonly code: "unopenable" }
  /** Toward agents, with nobody having asked. */
  | { readonly code: "would_share" };

/** Why a note's level or key would change. */
export type Intent =
  /** The person set this note's own level. */
  | "own"
  /** The person set the rule that decides this note. */
  | "share"
  /** The person moved it, or changed the rules, so another level applies. */
  | "move"
  /** The person brought it back from the trash. */
  | "restore"
  /** A new note: no earlier level to protect. */
  | "create"
  /** A list's access check, an unrelated edit, a save, an accept. */
  | "automatic"
  /** Confirming the level of a note a bridge filed. */
  | "bridge-filed";

export type Decision =
  | { readonly ok: true; readonly key: number }
  | { readonly ok: false; readonly refusal: Refusal };

/** A row of a listing whose metadata opened (or had none to open). */
type ListedNote = {
  readonly noteId: string;
  readonly sealKey: number;
  readonly metaNull: boolean;
  /** Where its metadata puts it, when that opened. */
  readonly path?: string | null;
};

interface SealGateDeps {
  readonly getAccountId: () => string | null;
  /** The level the rules give `path`, or null if no rules are read yet. */
  readonly levelOf?: (path: string | null) => Access | null;
}

const ok = (key: number): Decision => ({ ok: true, key });
const no = (refusal: Refusal): Decision => ({ ok: false, refusal });

/** A click whose write holds the lock, not yet seen to land. Until one is, nothing
 *  is sealed under a shared key. Only the server's list, showing it gone, or a
 *  DELETE that lands ends this: nothing puts its key back but the person approving
 *  it again. */
const isPending = (r: RevokeMarks) => r.asked > r.landed;
/** Off the list for good. A click whose write has no lock yet is not: a write
 *  already running must not see a Disconnect half done. */
const isOff = (r: RevokeMarks) => r.asked > 0 || r.landed > 0 || r.refused || r.taken;
/** The person disconnected it, or it went with one they did: not yet seen gone. */
const isUnconfirmed = (r: RevokeMarks) => isOff(r) && r.landed < Math.max(r.asked, 1);
const NEVER_ASKED: RevokeMarks = {
  clicked: 0,
  asked: 0,
  landed: 0,
  refused: false,
  taken: false,
};

/** What a lock does not undo, for one account. A mirror of the device record, plus
 *  what only this page's reads can say. */
type AccountState = {
  floor: number;
  owedAt: number;
  rotatedTo: number;
  docs: Map<VaultDocName, number>;
  revoked: Map<string, RevokeMarks>;
  /** Pins seen on one list with the same key, by bridge. What a Disconnect takes
   *  away is the key, and the document served at that moment may not show it. On
   *  one list, because a bridge disconnected and approved again has a new pin of
   *  its key that was never beside the old one. */
  sameKey: Map<string, Set<string>>;
  quarantine: Map<string, { held: number; freed: number }>;
  notes: Map<string, { up: number; down: number; key: number; path: string | null }>;
  pins: DeviceRecord["pins"];
  rules: DeviceRecord["rules"];
  ruleSettings: DeviceRecord["ruleSettings"];
  folders: DeviceRecord["folders"];
  /** Changed since it last reached the record. */
  dirty: boolean;
  /** O1 refused the last read of the documents, at this floor. Per page: every
   *  read asks again. */
  behind: number | null;
  /** The last read had a document with a mark that would not open, which is a replay
   *  under a newer number or junk. A write that needs that document fails
   *  on it anyway; this stops a shared save, which takes no lock. It does not end a
   *  refusal. Per page. */
  unopenable: boolean;
  /** The record could not be read or written. */
  noRecord: boolean;
  /** Re-secure sharing is running in the lock: the person's own way out of O1. The
   *  rotation goes past this too: the server's number, if above the floor. Only
   *  until it lands, and then the floor says so: a number that failed is not kept. */
  resecuring: boolean;
  past: number;
  /** Clicks on this page whose write has no lock yet. One in the record that is not
   *  here came from another tab, or from a tab that has gone. */
  readonly ownClicks: Set<string>;
  bridgesConfirmed: boolean;
};

function fromRecord(
  r: DeviceRecord,
): Omit<
  AccountState,
  "dirty" | "behind" | "unopenable" | "noRecord" | "resecuring" | "past" | "ownClicks"
> {
  return {
    floor: r.floor,
    owedAt: r.owedAt,
    rotatedTo: r.rotatedTo,
    docs: new Map(r.docs),
    revoked: new Map(r.revoked),
    sameKey: new Map([...r.sameKey].map(([id, ids]) => [id, new Set(ids)])),
    quarantine: new Map(r.quarantine),
    notes: new Map(r.notes),
    pins: r.pins,
    rules: r.rules,
    ruleSettings: r.ruleSettings,
    folders: r.folders,
    bridgesConfirmed: r.bridgesConfirmed,
  };
}

/** A Disconnect takes every pin seen beside it with its key. Its row needs a
 *  Disconnect of its own if it is connected. */
function takeSameKey(state: AccountState, bridgeId: string): void {
  for (const other of state.sameKey.get(bridgeId) ?? []) {
    const was = state.revoked.get(other);
    if (was && isOff(was)) continue;
    state.revoked.set(other, { ...(was ?? NEVER_ASKED), taken: true });
    state.dirty = true;
    takeSameKey(state, other);
  }
}

export function createSealGate({ getAccountId, levelOf = () => null }: SealGateDeps) {
  // Across a lock, by account: another account can unlock in the same page.
  const accounts = new Map<string, AccountState>();
  // Dropped on lock: the next listing and read show these again.
  const listedKey = new Map<string, number>();
  const bodyKey = new Map<string, number>();
  // Metadata that opens and will not decode. Apart from the quarantine: such a row
  // costs a holder of a shared key one listing to serve, and its decoding again
  // must not end a quarantine it did not start. Not in the record: every listing
  // says it again.
  const undecodable = new Set<string>();
  // Metadata that did not open at all, on a note a bridge filed. Its row is the
  // server's word, so no listed key stands for it: only `body` has to know.
  const unopened = new Set<string>();
  // This tab's own writes, in order, so a listing that started before one
  // does not undo it. Dropped on lock.
  const written = new Map<string, { readonly key: number; readonly at: number }>();
  let writes = 0;

  function stateOf(id: string): AccountState {
    let state = accounts.get(id);
    if (!state) {
      state = {
        ...fromRecord(EMPTY_RECORD),
        dirty: false,
        behind: null,
        unopenable: false,
        noRecord: false,
        resecuring: false,
        past: 0,
        ownClicks: new Set(),
      };
      accounts.set(id, state);
    }
    return state;
  }
  const account = () => stateOf(getAccountId() ?? "");
  /** Whether this account has marks for the bridge that say `is`. */
  const marked = (bridgeId: string, is: (r: RevokeMarks) => boolean) => {
    const r = account().revoked.get(bridgeId);
    return r !== undefined && is(r);
  };

  function raiseFloor(key: number): void {
    const state = account();
    if (key <= state.floor) return;
    state.floor = key;
    state.dirty = true;
  }

  const held = (noteId: string) => {
    const q = account().quarantine.get(noteId);
    return (q !== undefined && q.held > q.freed) || undecodable.has(noteId);
  };

  /** The only shared key a new seal may use, except a rotation's next one. */
  function version(): number {
    const { floor, resecuring, past } = account();
    return Math.max(1, floor, resecuring ? past : 0);
  }

  const owesIn = ({ owedAt, rotatedTo, revoked }: AccountState) =>
    (owedAt > 0 && owedAt >= rotatedTo) || [...revoked.values()].some(isPending);

  function oweIn(state: AccountState): void {
    state.owedAt = Math.max(state.owedAt, state.floor, 1, state.rotatedTo);
    state.dirty = true;
  }

  /** O1, R: why nothing new may go under a shared key now, if so. */
  function blockedIn(state: AccountState): Refusal | null {
    if (state.noRecord) return { code: "no_record" };
    if (state.behind !== null && !state.resecuring) {
      return { code: "older_key", floor: state.behind };
    }
    return null;
  }

  /** G2, G4: the shared key for a seal now, or the next one for a rotation. */
  function shared(rotating = false): Decision {
    const state = account();
    const blocked = blockedIn(state);
    if (blocked) return no(blocked);
    if (rotating) return ok(version() + 1);
    if (owesIn(state)) return no({ code: "rotate_first" });
    return ok(version());
  }

  function raise(intent: Intent, keptPrivate = false): Decision {
    if (keptPrivate && intent !== "own") return no({ code: "would_share" });
    if (intent === "automatic" || intent === "bridge-filed") return no({ code: "would_share" });
    return shared();
  }

  /** Last seen under the content key, by this device. */
  const seenPrivate = (noteId: string) => {
    const n = account().notes.get(noteId);
    return n !== undefined && n.down >= n.up;
  };

  /** G9: rules that passed the mark give the note's last private place a shared
   *  level, so a listing naming a shared key for it is what those rules did. Its
   *  metadata under that key says nothing: a connected bridge can seal that. The
   *  place is one this device wrote the note at, never one a listing named. */
  function vouched(noteId: string): boolean {
    const state = account();
    if (state.behind !== null) return false;
    const level = levelOf(state.notes.get(noteId)?.path ?? null);
    return level === "shared" || level === "trusted";
  }

  /** Last seen under the content key, then listed on a shared key, by nobody's
   *  word but the listing's. */
  const raisedUnvouched = (noteId: string) =>
    (listedKey.get(noteId) ?? 0) > 0 && seenPrivate(noteId) && !vouched(noteId);

  function body(noteId: string, kind: "save" | "accept"): Decision {
    if (unopened.has(noteId)) return no({ code: "quarantined" });
    const listed = listedKey.get(noteId);
    const read = bodyKey.get(noteId);
    const seen = Math.min(listed ?? read ?? 0, read ?? listed ?? 0);
    const raised = (listed ?? 0) > 0 && seenPrivate(noteId);
    if (seen === 0 && !raised) return ok(0);
    if (held(noteId)) return no({ code: "quarantined" });
    // G9, then G1: whatever opened under what, it stays where it was last seen.
    if (raised && !vouched(noteId)) return ok(0);
    // Takes no lock, so it can run during Re-secure sharing, which is the one thing
    // that goes while the server is behind.
    const { behind, unopenable } = account();
    if (behind !== null) return no({ code: "older_key", floor: behind });
    const under = shared();
    if (!under.ok) return under;
    if (unopenable) return no({ code: "unopenable" });
    if (kind === "save" && (read ?? seen) < under.key) {
      return no({ code: "stale_key", current: under.key });
    }
    return under;
  }

  /** Last seen under the content key, there. */
  function markPrivate(noteId: string, path?: string | null): void {
    const state = account();
    const was = state.notes.get(noteId);
    const place = path === undefined ? (was?.path ?? null) : path;
    if (was && was.down >= was.up && was.key === 0 && was.path === place) return;
    // Up by one for a new sighting, or a merge could not tell which place is newer. A
    // place only taken away stays level, so the merge keeps an own write's newer one.
    const cleared = place === null && was !== undefined && was.down >= was.up;
    const down = was ? Math.max(was.down, was.up) + (cleared ? 0 : 1) : 0;
    state.notes.set(noteId, { up: was?.up ?? 0, down, key: 0, path: place });
    state.dirty = true;
  }

  /** Under `key`, on this device's own word: a write it made, or a body it read. */
  function markShared(noteId: string, key: number): void {
    const state = account();
    const was = state.notes.get(noteId);
    const up = was && was.up > was.down ? was.up : (was?.down ?? 0) + 1;
    if (was && was.up === up && was.key === key) return;
    state.notes.set(noteId, { up, down: was?.down ?? 0, key, path: was?.path ?? null });
    state.dirty = true;
  }

  /** The record merged in, with what follows from it. A pin another tab saw beside
   *  one disconnected here goes too. A click in another tab counts as this page's
   *  Disconnect from here on: the person asked, and that tab may have gone, so
   *  nothing could end the wait for its lock. If it is still there it sends the
   *  DELETE, and until then shared writes here say to disconnect it again. */
  function absorbInto(state: AccountState, merged: DeviceRecord): void {
    Object.assign(state, fromRecord(merged));
    for (const [id, r] of state.revoked) {
      if (r.clicked > r.asked && !state.ownClicks.has(id)) {
        state.revoked.set(id, { ...r, asked: r.clicked });
        state.dirty = true;
      }
    }
    for (const [id, r] of state.revoked) {
      if (isOff(r) && !(r.refused && r.asked === 0)) takeSameKey(state, id);
    }
  }

  const recordOf = (state: AccountState): DeviceRecord => ({
    floor: state.floor,
    owedAt: state.owedAt,
    rotatedTo: state.rotatedTo,
    docs: state.docs,
    revoked: state.revoked,
    sameKey: state.sameKey,
    quarantine: state.quarantine,
    notes: state.notes,
    pins: state.pins,
    rules: state.rules,
    ruleSettings: state.ruleSettings,
    folders: state.folders,
    bridgesConfirmed: state.bridgesConfirmed,
  });

  function freeFrom(state: AccountState, noteId: string): void {
    const q = state.quarantine.get(noteId);
    if (!q || q.freed >= q.held) return;
    state.quarantine.set(noteId, { held: q.held, freed: q.held });
    state.dirty = true;
  }

  return {
    version,

    /** G1, G4: the key `level` calls for. For planning: a re-seal also asks
     *  `shared`, since a rotation may be owed. */
    keyFor(level: Access, rotating = false): number {
      if (level === "private") return 0;
      return rotating ? version() + 1 : version();
    },

    shared,

    /** G7, G8, G11: whether `intent` may take a note toward agents. Rules the server
     *  served from an older copy cannot share a note on their own. One the person made
     *  private is opened by its own setting only. */
    raise,

    /** A new note: no earlier level to protect. */
    create(level: Access): Decision {
      return level === "private" ? ok(0) : raise("create");
    },

    /** W1: the key a bridge being approved is given. */
    wrap(): Decision {
      return shared();
    },

    /**
     * A body write: a save (sealed against the text the person read) or an
     * accept (the proposal's text, which needs no earlier body).
     */
    body,

    /**
     * A body write the server refused under `sent`, after reading again. Sent
     * again only if this answer moved. If it did not, the server named a key
     * this page has no reason to use: from key 0 that would share the note
     * unasked (G8), and from a shared key the body has to be read again.
     */
    bodyAgain(noteId: string, kind: "save" | "accept", sent: number): Decision {
      const next = body(noteId, kind);
      if (!next.ok || next.key !== sent) return next;
      return no(sent === 0 ? { code: "would_share" } : { code: "stale_key", current: sent });
    },

    /** Metadata sealed on a row that keeps its key (a re-seal uses `shared`).
     *  Only the key its metadata last opened under counts, so a row with none
     *  is on the content key whatever the server lists. */
    note(noteId: string): Decision {
      const listed = listedKey.get(noteId) ?? 0;
      if (listed === 0) return ok(0);
      if (held(noteId)) return no({ code: "quarantined" });
      // G9: metadata under a shared key on a note last seen private. Nothing goes
      // on top of that until the rules vouch for it, or the person opens the note.
      if (raisedUnvouched(noteId)) return no({ code: "would_share" });
      const under = shared();
      if (!under.ok) return under;
      if (listed < under.key) return no({ code: "stale_key", current: under.key });
      return under;
    },

    /** O1: the documents were read. Take the version only if it is not older
     *  than anything this device has seen for the account, and the bridges
     *  document, written in the same batch as every key change, agrees. `docs` holds
     *  each document's version as it opened: a version is taken only once what it
     *  is bound to has opened. A refusal stays until a read passes, and blocks
     *  shared writes only. The server's answer is unchecked JSON: anything but a
     *  whole number compares false both ways and would pass here, then poison the
     *  floor. */
    observeDocs(
      reported: number,
      bridgesDoc: number | null,
      docs: ReadonlyMap<VaultDocName, number> = new Map(),
    ): Decision {
      const state = account();
      const floor = Math.max(state.floor, bridgesDoc ?? 0);
      // Sealed by this account, whatever else is wrong with this read.
      if (bridgesDoc !== null) raiseFloor(bridgesDoc);
      const docBehind = [...state.docs].some(([name, mark]) => (docs.get(name) ?? mark) < mark);
      if (
        docBehind ||
        !Number.isInteger(reported) ||
        reported < floor ||
        (bridgesDoc !== null && bridgesDoc < reported)
      ) {
        state.behind = floor;
        return no({ code: "older_key", floor });
      }
      // One that will not open cannot be shown to be at its mark, so this read cannot
      // end a refusal.
      if (!state.unopenable) state.behind = null;
      for (const [name, v] of docs) {
        if (v > (state.docs.get(name) ?? 0)) {
          state.docs.set(name, v);
          state.dirty = true;
        }
      }
      if (bridgesDoc !== null) raiseFloor(reported);
      return ok(reported);
    },

    /** At unlock, before any listing: the keys this device last saw, so a write
     *  in that gap is not sealed as if the notes were new. The listing replaces them. */
    seedFromRecord(): void {
      for (const [id, n] of account().notes) listedKey.set(id, n.down >= n.up ? 0 : n.key);
    },

    /** The person has confirmed or changed the account's bridges in this browser:
     *  see `DeviceRecord.bridgesConfirmed`. */
    bridgesConfirmed: () => account().bridgesConfirmed,
    confirmBridges(): void {
      const state = account();
      if (state.bridgesConfirmed) return;
      state.bridgesConfirmed = true;
      state.dirty = true;
    },

    /** Below the mark at the last read, or no record: nothing new is shared. */
    blocked: (): Refusal | null => blockedIn(account()),
    isBehind: () => account().behind !== null,
    /** The mark for one document. Zero: this device has seen no bound copy of it. */
    docMark: (name: VaultDocName) => account().docs.get(name) ?? 0,
    /** About to write a document, while refused, at a version at or below its mark:
     *  onto a replay. A read of that must not pass, or this write would launder what
     *  it went over. So the mark moves past it, before the write is sent, since a
     *  write can land with no answer that says so. Only Re-secure sharing, which writes
     *  what is in the record, gets above that. Says whether it did. */
    writingOver(name: VaultDocName, version: number): boolean {
      const state = account();
      const mark = state.docs.get(name) ?? 0;
      if (version > mark) return false;
      state.docs.set(name, mark + 1);
      state.dirty = true;
      return true;
    },
    /** Its own write of a document landed, at the version it was bound to. */
    wroteDoc(name: VaultDocName, version: number): void {
      const state = account();
      if (version <= (state.docs.get(name) ?? 0)) return;
      state.docs.set(name, version);
      state.dirty = true;
    },
    /** The newest pins and rules, for Re-secure sharing to write back. Not from a
     *  read O1 refused. */
    observeContent(
      pins: { at: number; value: ReadonlyArray<BridgePin> } | null,
      rules: {
        at: number;
        value: DeviceRecord["rules"]["value"];
        settings?: DeviceRecord["ruleSettings"]["value"];
      } | null,
      folders: { at: number; value: DeviceRecord["folders"]["value"] } | null = null,
    ): void {
      const state = account();
      const take = <K extends "pins" | "rules" | "ruleSettings" | "folders">(
        k: K,
        next: AccountState[K] | null,
      ) => {
        if (next && next.at > state[k].at) {
          state[k] = next;
          state.dirty = true;
        }
      };
      take("pins", pins);
      take("rules", rules && { at: rules.at, value: rules.value });
      // The settings travel in the rules document, at its version.
      take(
        "ruleSettings",
        rules && { at: rules.at, value: rules.settings ?? DEFAULT_RULES_SETTINGS },
      );
      take("folders", folders);
    },
    recordedPins: () => account().pins.value,
    recordedRules: () => account().rules,
    /** The settings from the same rules document. */
    recordedRuleSettings: () => account().ruleSettings,

    /** The folders' newest copy too. */
    recordedFolders: () => account().folders,

    /** A document that will not open, on a device with a mark for it: it cannot be
     *  shown to be at or above that mark. */
    docWontOpen(name: VaultDocName): void {
      const state = account();
      if ((state.docs.get(name) ?? 0) > 0) state.unopenable = true;
    },
    /** A read of the documents starts: only it can say a document opens again. */
    readingDocs(): void {
      account().unopenable = false;
    },
    isUnopenable: () => account().unopenable,

    /** Mark taken before a listing is requested, for `observeListing`. */
    writeMark: () => writes,

    /** The latest listing, replacing the one before. A row left out would not
     *  open, so it names nothing. A write of this tab's after the listing's
     *  `mark` is newer than the listing, so it stands. */
    observeListing(rows: Iterable<ListedNote>, mark: number): void {
      listedKey.clear();
      for (const { noteId, sealKey, metaNull, path } of rows) {
        const key = metaNull ? 0 : sealKey;
        listedKey.set(noteId, key);
        raiseFloor(key);
        // A key above 0 on a note last seen private is the listing's word: it stays
        // marked private until this device's own read or write says otherwise.
        const crossed = written.get(noteId);
        if (crossed && crossed.at > mark) continue;
        // Its place is the server's word too: it can replay any older row of the note
        // this device wrote. So it only confirms the place this device's own write
        // set, or takes it away.
        const place = account().notes.get(noteId)?.path ?? null;
        if (key === 0) markPrivate(noteId, !metaNull && path === place ? place : null);
        else if (!account().notes.has(noteId)) markShared(noteId, key);
        else if (!seenPrivate(noteId)) markShared(noteId, key);
      }
      for (const [noteId, { key, at }] of written) {
        if (at > mark) listedKey.set(noteId, key);
      }
    },

    /** A body opened under `key`: as good a proof of that key as a listed row,
     *  so a save of it is never sealed under an older one. */
    observeBody(noteId: string, key: number, opened = false): void {
      // A warm-up does not change what the open editor's text was read under, on a
      // note last seen private: G5 goes on refusing that text a shared key.
      if (opened || key === 0 || !seenPrivate(noteId)) bodyKey.set(noteId, key);
      raiseFloor(key);
      // G6, on the record. G9: only the person opening it ends the private mark: they
      // then see that text. A search's warm-up or an export sees nobody reading it, and
      // the text open in an editor is still their private one.
      if (key === 0) markPrivate(noteId);
      else if (opened || !seenPrivate(noteId)) markShared(noteId, key);
    },

    /** A body opened under `key` only to be sealed again: the key is real, so
     *  nothing new goes under an older one. What the note was last seen as is
     *  left alone, since nobody read the text. */
    observeKey: raiseFloor,

    /** Whether this device last saw the note private in any way: by the listing, by
     *  the body read, or by its own mark, which only the person ends. Decides no key:
     *  it is what text typed into the note now is recorded as. */
    isPrivate(noteId: string): boolean {
      if (unopened.has(noteId) || seenPrivate(noteId)) return true;
      const listed = listedKey.get(noteId);
      const read = bodyKey.get(noteId);
      // Seen by neither: private.
      return (listed ?? read ?? 0) === 0 || (read ?? listed ?? 0) === 0;
    },

    /** The same of its own mark alone, with a stored record's beside it, and without
     *  taking that record in. */
    isPrivateWith(noteId: string, stored: DeviceRecord): boolean {
      const here = account().notes.get(noteId);
      const there = stored.notes.get(noteId);
      if (!here && !there) return false;
      const down = Math.max(here?.down ?? 0, there?.down ?? 0);
      return down >= Math.max(here?.up ?? 0, there?.up ?? 0);
    },

    /** The person's own rules give the note's last private place a shared level. */
    vouches: (noteId: string) => vouched(noteId),

    /** Last seen under the content key, and a listing says otherwise. */
    isRaised: (noteId: string) => (listedKey.get(noteId) ?? 0) > 0 && seenPrivate(noteId),

    /** This tab's own write landed under a key this gate gave it. */
    wrote(noteId: string, key: number, path?: string | null): void {
      listedKey.set(noteId, key);
      bodyKey.set(noteId, key);
      written.set(noteId, { key, at: ++writes });
      // G9: a place only where rules that passed the mark make it private. The path
      // written can be one the server replayed, under rules it replayed.
      const own = path == null || (account().behind === null && levelOf(path) === "private");
      if (key === 0) markPrivate(noteId, own ? path : null);
      else markShared(noteId, key);
    },

    /** About to send a write that moves the note to `path`. Its answer can be lost
     *  while the write lands, so the place it leaves must not vouch until a write or
     *  a listing says where it is: cleared now, before the record is written. Level,
     *  so a merge with a copy that still has the old place keeps neither. */
    leaving(noteId: string, path: string | null): void {
      const state = account();
      const was = state.notes.get(noteId);
      if (!was || was.path === null || was.path === path) return;
      state.notes.set(noteId, { ...was, path: null });
      state.dirty = true;
    },

    /** A rotation moved this row. It says nothing about whose key that is: one last
     *  seen private stays so, or the rotation would end the mark that holds it. */
    rotatedRow(noteId: string, key: number): void {
      if (!seenPrivate(noteId)) {
        listedKey.set(noteId, key);
        bodyKey.set(noteId, key);
        markShared(noteId, key);
      } else listedKey.set(noteId, key);
      written.set(noteId, { key, at: ++writes });
    },

    /** For a request that can outlast a lock: its outcome belongs to the
     *  account it started for, whoever is unlocked when it lands. */
    owner() {
      const state = account();
      return {
        /** O3: a rotation landed. Sharing writes run one at a time, so nothing
         *  was owed since this one was planned. */
        rotated(version: number): void {
          state.floor = Math.max(state.floor, version);
          state.rotatedTo = Math.max(state.rotatedTo, version);
          state.dirty = true;
        },
        owe(): void {
          oweIn(state);
        },
        owes: () => owesIn(state),
        /** W5: the click. Nothing else changes until its write holds the lock. */
        disconnectClicked(bridgeId: string): void {
          const was = state.revoked.get(bridgeId) ?? NEVER_ASKED;
          state.revoked.set(bridgeId, {
            ...was,
            clicked: Math.max(was.clicked, was.asked, was.landed) + 1,
          });
          state.ownClicks.add(bridgeId);
          state.dirty = true;
        },
        /** W5: its write holds the lock. From this moment nothing is sealed under a
         *  shared key until the DELETE is seen to land. */
        revoke(bridgeId: string): void {
          const was = state.revoked.get(bridgeId) ?? NEVER_ASKED;
          const asked =
            was.clicked > Math.max(was.asked, was.landed)
              ? was.clicked
              : Math.max(was.asked, was.landed) + 1;
          state.revoked.set(bridgeId, { ...was, asked, clicked: Math.max(was.clicked, asked) });
          state.ownClicks.delete(bridgeId);
          state.dirty = true;
          takeSameKey(state, bridgeId);
        },
        /** It is gone: no wrap, ever. */
        revokeConfirmed(bridgeId: string): void {
          const was = state.revoked.get(bridgeId) ?? NEVER_ASKED;
          state.revoked.set(bridgeId, {
            ...was,
            landed: Math.max(was.landed, was.asked, 1),
            refused: false,
          });
          state.dirty = true;
        },
        /** The server refused its approve, so it is not on the list, and it has to
         *  be disconnected if it turns out to be connected after all. */
        approveRefused(bridgeId: string): void {
          state.revoked.set(bridgeId, {
            ...(state.revoked.get(bridgeId) ?? NEVER_ASKED),
            refused: true,
          });
          state.dirty = true;
        },
        /** W5: disconnects not yet seen to land. */
        pendingRevokes: (): ReadonlyArray<string> =>
          [...state.revoked].filter(([, r]) => isPending(r)).map(([id]) => id),
        /** Re-secure sharing holds the lock: the one write O1 lets through. */
        resecuring(on: boolean, past = 0): void {
          state.resecuring = on;
          state.past = on ? past : 0;
        },
        /** For the record's read and write, whoever is unlocked when it answers. */
        record(): DeviceRecord {
          return recordOf(state);
        },
        isDirty: () => state.dirty,
        /** About to be written. A change from here on counts for the next write. */
        taken(): void {
          state.dirty = false;
        },
        /** Merged with what the store holds. Keeps what changed since it was read. */
        absorb(stored: DeviceRecord): void {
          absorbInto(state, mergeRecords(recordOf(state), stored));
        },
        recordFailed(failed: boolean): void {
          state.noRecord = failed;
        },
        /** What was taken did not reach the store. */
        unsaved(): void {
          state.dirty = true;
        },
      };
    },

    owe(): void {
      oweIn(account());
    },

    /** The pins of a bridges document this page opened or wrote. It can be the first
     *  to show a pin of a key the person has already disconnected. */
    observePins(pins: ReadonlyArray<BridgePin>): void {
      const state = account();
      for (const { bridge_id, key } of pins) {
        for (const other of pins) {
          if (other.key !== key || other.bridge_id === bridge_id) continue;
          const seen = state.sameKey.get(bridge_id) ?? new Set<string>();
          if (seen.has(other.bridge_id)) continue;
          state.sameKey.set(bridge_id, seen.add(other.bridge_id));
          state.dirty = true;
        }
      }
      for (const { bridge_id } of pins) {
        const revoked = state.revoked.get(bridge_id);
        if (revoked && isOff(revoked) && !(revoked.refused && revoked.asked === 0)) {
          takeSameKey(state, bridge_id);
        }
      }
    },

    quarantine(noteId: string): void {
      const state = account();
      const q = state.quarantine.get(noteId);
      if (q && q.held > q.freed) return;
      state.quarantine.set(noteId, { held: (q?.held ?? 0) + 1, freed: q?.freed ?? 0 });
      state.dirty = true;
    },
    release(noteId: string): void {
      freeFrom(account(), noteId);
    },
    isQuarantined: held,
    /** The row's metadata opened and will not decode. */
    wontDecode(noteId: string): void {
      undecodable.add(noteId);
    },
    /** The row's metadata did not open. */
    wontOpen(noteId: string): void {
      undecodable.add(noteId);
      unopened.add(noteId);
    },
    /** It decodes now: ends only what `wontDecode` or `wontOpen` started. */
    decodes(noteId: string): void {
      undecodable.delete(noteId);
      unopened.delete(noteId);
    },

    isRevoked: (bridgeId: string) => marked(bridgeId, isOff),
    /** A Disconnect of this pin, or of one seen beside it with its key, was clicked
     *  and is waiting for the lock. */
    isDisconnecting(bridgeId: string): boolean {
      const { revoked, sameKey } = account();
      const clicked = (id: string) => {
        const r = revoked.get(id);
        return r !== undefined && r.clicked > r.asked;
      };
      const seen = new Set<string>();
      const walk = (id: string): boolean => {
        if (clicked(id)) return true;
        seen.add(id);
        return [...(sameKey.get(id) ?? [])].some((other) => !seen.has(other) && walk(other));
      };
      return walk(bridgeId);
    },
    wasApproveRefused: (bridgeId: string) => marked(bridgeId, (r) => r.refused && r.asked === 0),
    /** The person disconnected it, and that has not been seen to land. */
    isDisconnectUnconfirmed: (bridgeId: string) => marked(bridgeId, isUnconfirmed),

    /** The person forgot this device: nothing of this account's is kept, not even
     *  for the life of the page. */
    forget(accountId: string): void {
      accounts.delete(accountId);
    },

    /** O2: forget what the next listing and read show again. A lock undoes nothing
     *  in the device record: no rotation, no revoke, no quarantine, no mark. */
    clear(): void {
      listedKey.clear();
      bodyKey.clear();
      undecodable.clear();
      unopened.clear();
      written.clear();
      for (const state of accounts.values()) {
        state.behind = null;
        state.unopenable = false;
      }
    },
  };
}

export type SealGate = ReturnType<typeof createSealGate>;
