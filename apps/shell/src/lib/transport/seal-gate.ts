/**
 * The one place the browser decides which key a note's body or metadata is
 * sealed under, and whether a bridge may be given a key.
 *
 * It holds no key and makes no request. It answers synchronously from what
 * this page observed itself, and it never uses a key the server names: a row's
 * `seal_key` counts only once that row's metadata opened under it, and a body's
 * only once the body opened.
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
 * | G10 | a metadata seal on a shared row | the row is under a key below `version()` | `stale_key` |
 * | W1 | a wrap for a bridge being approved | a rotation is owed | `rotate_first` |
 * | W2 | any wrap | the pin's bridge was revoked here | left out of the wrap, whatever the server lists |
 * | W4 | an approve | the key is pinned to another bridge still connected | refused (`pin` in `sealed-vault.ts`) |
 * | W5 | a Disconnect | from the click, whatever the server answers | no wrap for its key; once its write holds the lock, nothing new under a shared key until a DELETE is seen to land (see `pendingRevokes`) |
 * | W6 | a revoke | always | belongs to the account it started for |
 * | O1 | a read of the documents | below the floor, or the bridges document behind it | `older_key` |
 * | O2 | a lock | always | keep floor, owed and revoked per account; drop the rest |
 * | O3 | a rotation landed | always | floor = v, owed cleared |
 * | Q | a note whose head or metadata this page could not open | it stays at its level and key, until the rule the person sets that decides it, or a lock | G3 applies |
 */

import type { Access } from "@/lib/api/types";
import type { BridgePin } from "@/lib/folders/vault-docs";

export type Refusal =
  /** A rotation is owed: rotate, then ask again. */
  | { readonly code: "rotate_first" }
  /** This page could not open the note, so nothing new is written to it. */
  | { readonly code: "quarantined" }
  /** Read under an older key than `current`: read it again. */
  | { readonly code: "stale_key"; readonly current: number }
  /** The server is behind what this page has seen for the account. */
  | { readonly code: "older_key"; readonly floor: number }
  /** Toward agents, with nobody having asked. */
  | { readonly code: "would_share" };

/** Why a note's level or key would change. */
export type Intent =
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
export type ListedNote = {
  readonly noteId: string;
  readonly sealKey: number;
  readonly metaNull: boolean;
};

export interface SealGateDeps {
  readonly getAccountId: () => string | null;
}

const ok = (key: number): Decision => ({ ok: true, key });
const no = (refusal: Refusal): Decision => ({ ok: false, refusal });

/** A bridge this page disconnected, by id: a key is reached only through a pin. */
export type RevokedBridge = {
  /** No DELETE has been seen to land. Until one has, nothing is sealed under a
   *  shared key. Only the server's list, showing it gone, or a DELETE that lands
   *  ends this: nothing puts its key back but the person approving it again. */
  readonly pending: boolean;
  /** Nobody disconnected it: the server refused its approve, and lists it anyway. */
  readonly refusedApprove?: true;
};

/** What a lock does not undo, for one account. */
type AccountState = {
  floor: number;
  owed: boolean;
  readonly revoked: Map<string, RevokedBridge>;
  /** The person disconnected these, and no DELETE has been seen to land. Only ever
   *  shown: the row has to go on saying so, whatever became of the pin. */
  readonly unconfirmed: Set<string>;
  /** Pins this page has seen on one list with the same key, by bridge. What a
   *  Disconnect takes away is the key, and the document served at that moment may
   *  not show it. On one list, because a bridge disconnected and approved again has
   *  a new pin of its key that was never beside the old one. */
  readonly sameKey: Map<string, Set<string>>;
  /** Disconnects the person clicked whose write does not hold the lock yet. A
   *  rotation ahead of one gets no wrap for it (see `isDisconnecting`). */
  readonly clicked: Set<string>;
};

/** A Disconnect takes every pin seen beside it with its key. Its row needs a
 *  Disconnect of its own if it is connected. */
function takeSameKey(state: AccountState, bridgeId: string): void {
  for (const other of state.sameKey.get(bridgeId) ?? []) {
    if (state.revoked.has(other)) continue;
    state.revoked.set(other, { pending: false });
    state.unconfirmed.add(other);
    takeSameKey(state, other);
  }
}

export function createSealGate({ getAccountId }: SealGateDeps) {
  // Across a lock, by account: another account can unlock in the same page.
  const accounts = new Map<string, AccountState>();
  // Dropped on lock.
  const listedKey = new Map<string, number>();
  const bodyKey = new Map<string, number>();
  const quarantined = new Set<string>();
  // Metadata that opens and will not decode. Apart from `quarantined`: such a row
  // costs a holder of a shared key one listing to serve, and its decoding again
  // must not end a quarantine it did not start.
  const undecodable = new Set<string>();
  // Metadata that did not open at all, on a note a bridge filed. Its row is the
  // server's word, so no listed key stands for it: only `body` has to know.
  const unopened = new Set<string>();
  const held = (noteId: string) => quarantined.has(noteId) || undecodable.has(noteId);
  // This tab's own writes, in order, so a listing that started before one
  // does not undo it. Dropped on lock.
  const written = new Map<string, { readonly key: number; readonly at: number }>();
  let writes = 0;

  function account(): AccountState {
    const id = getAccountId() ?? "";
    let state = accounts.get(id);
    if (!state) {
      state = {
        floor: 0,
        owed: false,
        revoked: new Map(),
        unconfirmed: new Set(),
        sameKey: new Map(),
        clicked: new Set(),
      };
      accounts.set(id, state);
    }
    return state;
  }

  function raiseFloor(key: number): void {
    const state = account();
    state.floor = Math.max(state.floor, key);
  }

  /** The only shared key a new seal may use, except a rotation's next one. */
  const version = () => Math.max(1, account().floor);

  const owesIn = ({ owed, revoked }: AccountState) =>
    owed || [...revoked.values()].some((r) => r.pending);

  /** G2, G4: the shared key for a seal now, or the next one for a rotation. */
  function shared(rotating = false): Decision {
    if (rotating) return ok(version() + 1);
    if (owesIn(account())) return no({ code: "rotate_first" });
    return ok(version());
  }

  function raise(intent: Intent): Decision {
    if (intent === "automatic" || intent === "bridge-filed") return no({ code: "would_share" });
    return shared();
  }

  function body(noteId: string, kind: "save" | "accept"): Decision {
    if (unopened.has(noteId)) return no({ code: "quarantined" });
    const listed = listedKey.get(noteId);
    const read = bodyKey.get(noteId);
    const seen = Math.min(listed ?? read ?? 0, read ?? listed ?? 0);
    if (seen === 0) return ok(0);
    if (held(noteId)) return no({ code: "quarantined" });
    const under = shared();
    if (!under.ok) return under;
    if (kind === "save" && (read ?? seen) < under.key) {
      return no({ code: "stale_key", current: under.key });
    }
    return under;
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

    /** G7, G8: whether `intent` may take a note toward agents. Rules the server
     *  served from an older copy cannot share a note on their own. */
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
      const under = shared();
      if (!under.ok) return under;
      if (listed < under.key) return no({ code: "stale_key", current: under.key });
      return under;
    },

    /** O1: the documents were read. Take the version only if it is not older
     *  than anything this page has seen for the account, and the bridges
     *  document, written in the same batch as every key change, agrees. The
     *  server's answer is unchecked JSON: anything but a whole number compares
     *  false both ways and would pass here, then poison the floor. */
    observeDocs(reported: number, bridgesDoc: number): Decision {
      const floor = Math.max(account().floor, bridgesDoc);
      if (!Number.isInteger(reported) || reported < floor || bridgesDoc < reported) {
        return no({ code: "older_key", floor });
      }
      raiseFloor(reported);
      return ok(reported);
    },

    /** Mark taken before a listing is requested, for `observeListing`. */
    writeMark: () => writes,

    /** The latest listing, replacing the one before. A row left out would not
     *  open, so it names nothing. A write of this tab's after the listing's
     *  `mark` is newer than the listing, so it stands. */
    observeListing(rows: Iterable<ListedNote>, mark: number): void {
      listedKey.clear();
      for (const { noteId, sealKey, metaNull } of rows) {
        const key = metaNull ? 0 : sealKey;
        listedKey.set(noteId, key);
        raiseFloor(key);
      }
      for (const [noteId, { key, at }] of written) {
        if (at > mark) listedKey.set(noteId, key);
      }
    },

    /** A body opened under `key`: as good a proof of that key as a listed row,
     *  so a save of it is never sealed under an older one. */
    observeBody(noteId: string, key: number): void {
      bodyKey.set(noteId, key);
      raiseFloor(key);
    },

    /** This tab's own write landed under a key this gate gave it. */
    wrote(noteId: string, key: number): void {
      listedKey.set(noteId, key);
      bodyKey.set(noteId, key);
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
          state.owed = false;
        },
        owe(): void {
          state.owed = true;
        },
        owes: () => owesIn(state),
        /** W5: the click. Nothing else changes until its write holds the lock. */
        disconnectClicked(bridgeId: string): void {
          state.clicked.add(bridgeId);
        },
        /** W5: its write holds the lock. From this moment nothing is sealed under a
         *  shared key until the DELETE is seen to land. */
        revoke(bridgeId: string): void {
          state.clicked.delete(bridgeId);
          state.revoked.set(bridgeId, { pending: true });
          takeSameKey(state, bridgeId);
        },
        /** It is gone: no wrap, ever. */
        revokeConfirmed(bridgeId: string): void {
          state.revoked.set(bridgeId, { pending: false });
          state.unconfirmed.delete(bridgeId);
        },
        /** The server refused its approve, so it is not on the list, and it has to
         *  be disconnected if it turns out to be connected after all. */
        approveRefused(bridgeId: string): void {
          state.revoked.set(bridgeId, { pending: false, refusedApprove: true });
          state.unconfirmed.add(bridgeId);
        },
        /** W5: disconnects not yet seen to land. */
        pendingRevokes: (): ReadonlyArray<string> =>
          [...state.revoked].filter(([, r]) => r.pending).map(([id]) => id),
      };
    },

    owe(): void {
      account().owed = true;
    },

    /** The pins of a bridges document this page opened or wrote. It can be the first
     *  to show a pin of a key the person has already disconnected. */
    observePins(pins: ReadonlyArray<BridgePin>): void {
      const state = account();
      for (const { bridge_id, key } of pins) {
        for (const other of pins) {
          if (other.key !== key || other.bridge_id === bridge_id) continue;
          const seen = state.sameKey.get(bridge_id) ?? new Set<string>();
          state.sameKey.set(bridge_id, seen.add(other.bridge_id));
        }
      }
      for (const { bridge_id } of pins) {
        const revoked = state.revoked.get(bridge_id);
        if (revoked && !revoked.refusedApprove) takeSameKey(state, bridge_id);
      }
    },

    quarantine(noteId: string): void {
      quarantined.add(noteId);
    },
    release(noteId: string): void {
      quarantined.delete(noteId);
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

    isRevoked: (bridgeId: string) => account().revoked.has(bridgeId),
    /** A Disconnect of this pin, or of one seen beside it with its key, was clicked
     *  and is waiting for the lock. */
    isDisconnecting(bridgeId: string): boolean {
      const { clicked, sameKey } = account();
      const seen = new Set<string>();
      const walk = (id: string): boolean => {
        if (clicked.has(id)) return true;
        seen.add(id);
        return [...(sameKey.get(id) ?? [])].some((other) => !seen.has(other) && walk(other));
      };
      return walk(bridgeId);
    },
    wasApproveRefused: (bridgeId: string) =>
      account().revoked.get(bridgeId)?.refusedApprove === true,
    isRevokePending: (bridgeId: string) => account().revoked.get(bridgeId)?.pending === true,
    /** The person disconnected it, and that has not been seen to land. */
    isDisconnectUnconfirmed(bridgeId: string): boolean {
      const { revoked, unconfirmed } = account();
      return revoked.get(bridgeId)?.pending === true || unconfirmed.has(bridgeId);
    },

    /** O2: forget what was opened. A lock undoes no rotation and no revoke. */
    clear(): void {
      listedKey.clear();
      bodyKey.clear();
      quarantined.clear();
      undecodable.clear();
      unopened.clear();
      written.clear();
    },
  };
}

export type SealGate = ReturnType<typeof createSealGate>;
