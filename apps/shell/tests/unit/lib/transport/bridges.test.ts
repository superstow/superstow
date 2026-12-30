/**
 * The web transport's side of bridges: finding and approving one by its code,
 * the pins that name it, the shared key's rotation, and disconnecting or denying it.
 *
 * The sealed `bridges` document pins each approved bridge by id and by the key
 * this page approved, and a key is only ever taken from there. Every wrap made
 * here is recorded, so a test can say whom it went to.
 */

import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { ApiErrorResponse } from "@/lib/api/errors";
import type { Proposal } from "@/lib/api/types";
import { normaliseCode } from "@/lib/bridge-approval";
import {
  adForProposal,
  adForVaultDoc,
  decryptEnvelope,
  EnvelopeError,
  encryptEnvelope,
  sharedKeyFor,
} from "@/lib/crypto";
import { type BridgePin, decodeBridges, decodeRules } from "@/lib/folders/vault-docs";
import { TransportLockedError } from "@/lib/transport/errors";
import type { Transport } from "@/lib/transport/types";
import { asAnotherDevice } from "../../../support/web-locks";
import { APPROVAL_SECRET, type FakeServer, installFakeServer, reboundDoc } from "./fake-server";
import {
  approveBridge,
  bridgeKey,
  contentKey,
  intercept,
  json,
  TEST_KDF as KDF,
  TEST_SECRET as SECRET,
  unlockedHttpTransport as unlocked,
} from "./harness";

/** The key each wrap made here went to, in order. */
const wrappedFor = vi.hoisted(() => [] as string[]);
vi.mock("@/lib/crypto", async (original) => {
  const real = await original<typeof import("@/lib/crypto")>();
  return {
    ...real,
    sealSharedKeyForBridge: (...args: Parameters<typeof real.sealSharedKeyForBridge>) => {
      wrappedFor.push(Buffer.from(args[0]).toString("base64url"));
      return real.sealSharedKeyForBridge(...args);
    },
  };
});

/** A payload no key opens. */
const NOT_AN_ENVELOPE = "bm90IGFuIGVudmVsb3Bl";
const REVOKED_AT = "2026-11-04T00:00:00Z";

const PENDING = /Disconnect it again/;
const OLDER = /older shared key/;

const down = () => json(503, { code: "unavailable", message: "down" });
const failed = () => json(500, { code: "internal", message: "down" });
const forbidden = () => json(403, { code: "forbidden", message: "no" });
const noSuchRequest = () => json(404, { code: "not_found", message: "no such request" });
const rotationOwed = () =>
  json(409, { code: "conflict", message: "rotate first", details: { rotation_owed: true } });
const ended = () => new Response(null, { status: 204 });
const noAnswer = (): never => {
  throw new TypeError("Failed to fetch");
};

type Picks = (method: string, path: string, body: unknown) => boolean;

const isList: Picks = (method, path) => method === "GET" && path === "/bridges";
const isBatch: Picks = (method, path) => method === "POST" && path === "/notes/batch";
const isRotation: Picks = (method, path, body) =>
  isBatch(method, path, body) && (body as { rotation?: unknown }).rotation !== undefined;
const isRead =
  (route: string): Picks =>
  (method, path) =>
    method === "GET" && path === route;
const isDelete =
  (bridgeId: string): Picks =>
  (method, path) =>
    method === "DELETE" && path === `/bridges/${bridgeId}`;
const isApprove =
  (requestId: string): Picks =>
  (method, path) =>
    method === "POST" && path === `/bridges/requests/${requestId}/approve`;
const isAnyDelete: Picks = (method) => method === "DELETE";

/** `picks`, once a request `after` takes has been sent. */
function onceSent(after: Picks, picks: Picks): Picks {
  let seen = false;
  return (...request) => {
    seen ||= after(...request);
    return seen && picks(...request);
  };
}

/** Answer the first `times` requests `picks` takes with `answer`, until `stop`. The
 *  server never sees them, unless `lands`: then it applies each, and `answer` is given
 *  what it said. */
function answers(
  picks: Picks,
  answer: (said?: Response) => Response,
  { times = Number.POSITIVE_INFINITY, lands = false } = {},
) {
  let left = times;
  intercept((method, path, body, send) => {
    // Asked of every request, so that `onceSent` sees each.
    if (!picks(method, path, body) || left <= 0) return null;
    left--;
    return lands ? send().then(answer) : answer();
  });
  return {
    stop: () => {
      left = 0;
    },
  };
}

/** Hold the `nth` request `picks` takes until `release` is called. */
function hold(picks: Picks, nth = 1) {
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let seen = 0;
  intercept((method, path, body, send) =>
    picks(method, path, body) && ++seen === nth ? gate.then(send) : null,
  );
  return {
    release,
    reached: () => vi.waitFor(() => expect(seen).toBeGreaterThanOrEqual(nth)),
  };
}

/** The body of every request this page sent that `picks` takes, whoever answered it. */
function sent(picks: Picks): unknown[] {
  return (globalThis.fetch as unknown as MockInstance<typeof fetch>).mock.calls.flatMap(
    ([input, init]) => {
      const path = new URL(String(input)).pathname.replace(/^\/api\/v1/, "");
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      return picks(init?.method ?? "GET", path, body) ? [body] : [];
    },
  );
}

/** What a promise that must fail says to the person. */
const refusalOf = (work: Promise<unknown>): Promise<string> =>
  work.then(
    () => {
      throw new Error("it was not refused");
    },
    (err: Error) => err.message,
  );

const keyOf = (fill: number) => bridgeKey(fill).b64;

describe("bridges in the web transport", () => {
  let server: FakeServer;
  let transport: Transport;

  beforeEach(async () => {
    wrappedFor.length = 0;
    server = installFakeServer(KDF);
    server.requireExactBridges();
    transport = await unlocked();
  });

  afterEach(() => {
    transport.lock();
    vi.restoreAllMocks();
  });

  const approveOn = (t: Transport, fill: number, id: string) => approveBridge(server, t, fill, id);
  const approve = (fill: number, id: string) => approveOn(transport, fill, id);

  /** The page reloaded: what only its memory held is gone. */
  async function reload() {
    transport.lock();
    transport = await unlocked();
  }

  /** A bridge with `bridgeKey(fill)` asks to connect as `id`. */
  function ask(fill: number, id: string, label = id, publicKey = keyOf(fill)) {
    const k = bridgeKey(fill);
    server.addBridgeRequest({
      request_id: id,
      public_key: publicKey,
      fingerprint: k.fingerprint,
      label,
    });
    return k;
  }

  /** The same request, found by its code, with the key it asked with. */
  async function waiting(fill: number, id: string, label = id) {
    const k = ask(fill, id, label);
    const request = await transport.bridges.find(k.fingerprint);
    if (!request) throw new Error("no request");
    return { request, k };
  }

  /** The id the last approve of `requestId` named its bridge by. */
  const approveSent = (requestId: string) =>
    (sent(isApprove(requestId)).at(-1) as { bridge_id: string }).bridge_id;

  /** An approve that gets `answer`, and reaches the server only if it `lands`. Its pin
   *  stays. */
  async function unansweredApprove(
    fill: number,
    id: string,
    { answer = down as () => Response, lands = false } = {},
  ) {
    const { request, k } = await waiting(fill, id);
    answers(isApprove(id), answer, { times: 1, lands });
    await expect(transport.bridges.approve(request, APPROVAL_SECRET)).rejects.toThrow();
    return { request, k, bridgeId: approveSent(id) };
  }

  /** The key of `fill` offered again as `id`, spelt another way. The fingerprint
   *  still matches. */
  async function approveRespelt(fill: number, id: string) {
    const k = ask(fill, id, id, `${keyOf(fill)}=`);
    // Asked for directly: an earlier request for this key can still be there.
    const r = await transport.bridges.find(k.fingerprint);
    return transport.bridges.approve(
      { ...(r as NonNullable<typeof r>), request_id: id, public_key: `${k.b64}=` },
      APPROVAL_SECRET,
    );
  }

  const docNamed = (name: string) => {
    const doc = server.docs.get(name);
    if (!doc) throw new Error(`no ${name} document`);
    return doc;
  };
  const bridgesDoc = () => docNamed("bridges");

  /** The pins as stored. */
  async function pins(): Promise<ReadonlyArray<BridgePin>> {
    const doc = server.docs.get("bridges");
    if (!doc) return [];
    return decodeBridges(
      decryptEnvelope(doc.payload, await contentKey(server), adForVaultDoc("bridges", doc.version)),
    ).pins;
  }
  const pinnedKeys = async () => (await pins()).map((p) => p.key);
  const pinnedIds = async () => (await pins()).map((p) => p.bridge_id);

  async function sealDoc(value: unknown) {
    const { version } = bridgesDoc();
    server.docs.set("bridges", {
      payload: encryptEnvelope(
        new TextEncoder().encode(JSON.stringify(value)),
        await contentKey(server),
        adForVaultDoc("bridges", version),
      ),
      version,
    });
  }

  /** Serve an older `bridges` document as one that passes every version check. */
  async function replay(older: { payload: string; version: number }) {
    server.docs.set(
      "bridges",
      await reboundDoc(server, SECRET, "bridges", older, bridgesDoc().version),
    );
  }

  /** The server's row for bridge `id`. */
  const row = (id: string) => {
    const found = server.bridges.find((b) => b.bridge_id === id);
    if (!found) throw new Error(`no row ${id}`);
    return found;
  };

  /** A row for an id the server has no business listing. */
  function listRow(id: string, fill: number) {
    server.bridges.push({
      ...row(server.bridges[0]?.bridge_id ?? ""),
      bridge_id: id,
      wrapped: "",
      public_key: keyOf(fill),
      revoked_at: null,
    });
  }

  const listedRow = async (id: string) =>
    (await transport.bridges.list()).find((b) => b.bridge_id === id);

  const note = (id: string) => {
    const found = server.notes.get(id);
    if (!found) throw new Error(`no note ${id}`);
    return found;
  };

  /** A shared folder `work` with one note in it. */
  async function shared() {
    await transport.folders.settings.set("work", "shared");
    return transport.notes.createNote({ body: "x", path: "work/a" });
  }

  const createShared = () => transport.notes.createNote({ body: "new", path: "work/new" });

  /** Save on the text as it was read. */
  const typeOn = (noteId: string, read: { opCount: number; snapshotId: string }) =>
    transport.notes.patchBody(noteId, {
      body: "typed",
      opCount: read.opCount + 1,
      previousSnapshotId: read.snapshotId,
    });

  const sealedUnderOne = () => [...server.notes.values()].filter((n) => n.seal_key === 1);

  /** The shared key each save or accept of `noteId` sealed under, since call `from`. */
  const sealedSince = (from: number, noteId: string) =>
    server.calls
      .slice(from)
      .filter((c) => c.path === `/notes/${noteId}` || c.path === "/proposals/prop_1/accept")
      .filter((c) => c.method !== "GET")
      .map(
        (c) =>
          ((c.body?.snapshot ?? c.body?.materialized_snapshot) as { seal_key: number }).seal_key,
      );

  /** Accept a bridge's edit of `noteId`. */
  async function acceptEdit(noteId: string) {
    server.acceptsFor(noteId);
    const proposal = {
      proposal_id: "prop_1",
      target_note_id: noteId,
      pairing_id: "pair_1",
      nonce: "",
      associated_data: "",
      status: "pending",
      created_at: "2026-10-08T00:00:00Z",
      resolved_at: null,
      resolution_reason_ciphertext: null,
      body_ciphertext: encryptEnvelope(
        new TextEncoder().encode("edit"),
        await contentKey(server),
        adForProposal("prop_1", "pair_1"),
      ),
    } as unknown as Proposal;
    return transport.proposals.accept({ proposal, body: "edit" } as never);
  }

  /** The rules bridges may see, opened under shared key `version`. Throws if that is
   *  not the key they are under. */
  async function rulesForBridges(version: number) {
    const doc = docNamed("shared_rules");
    return decodeRules(
      decryptEnvelope(
        doc.payload,
        sharedKeyFor(await contentKey(server), version),
        adForVaultDoc("shared_rules", doc.version),
      ),
    );
  }

  /** Every copy of the rules for bridges sent since `from` that opens under key 1. */
  async function rulesSentUnderOne(from: number): Promise<string[]> {
    const key = sharedKeyFor(await contentKey(server), 1);
    return server.calls
      .slice(from)
      .filter((c) => c.path === "/notes/batch")
      .flatMap(
        (c) =>
          (c.body?.docs ?? []) as Array<{
            name: string;
            payload: string;
            expected_version: number;
          }>,
      )
      .filter((d) => d.name === "shared_rules")
      .map((d) => ({ ...d, ad: adForVaultDoc(d.name, d.expected_version + 1) }))
      .filter(({ payload, ad }) => {
        try {
          decryptEnvelope(payload, key, ad);
          return true;
        } catch (err) {
          if (err instanceof EnvelopeError && err.code === "decrypt_failed") return false;
          throw err;
        }
      })
      .map((d) => d.payload);
  }

  /** Disconnect `id`, which lands, with the rotation after it answered 500. */
  async function revokeWithRotationFailing(id: string) {
    answers(isRotation, failed, { times: 1 });
    await expect(transport.bridges.revoke(id)).rejects.toThrow(/did not finish/);
  }

  describe("a note's key follows its folder's level", () => {
    it("sharing a folder moves its notes to the shared key, un-sharing moves them back, and the rules bridges see are sealed", async () => {
      const made = await transport.notes.createNote({
        body: "agents may read this",
        path: "work/plan",
      });
      expect(note(made.note_id).seal_key).toBe(0);
      const before = note(made.note_id).snapshot.payload;

      await transport.folders.settings.set("capture", "trusted");
      expect(docNamed("shared_rules").version).toBe(1);
      expect(server.stored()).not.toContain("capture");

      await transport.folders.settings.set("work", "shared");
      expect(note(made.note_id)).toMatchObject({ access: "shared", seal_key: 1 });
      expect(note(made.note_id).snapshot.seal_key).toBe(1);
      expect(note(made.note_id).snapshot.payload).not.toBe(before);
      // Still readable here, from the head sealed under the shared key.
      expect((await transport.notes.readBody(made.note_id)).body).toBe("agents may read this");

      await transport.folders.settings.set("work", null);
      expect(note(made.note_id).seal_key).toBe(0);
      expect((await transport.notes.readBody(made.note_id)).body).toBe("agents may read this");
      expect(server.stored()).not.toContain("agents may read");
    });
  });

  describe("a bridge is approved by the code its own key makes", () => {
    it.each([
      ["kg48s 00qzx", "KG48S-00QZX"],
      ["KG48S-OOQZX", "KG48S-00QZX"],
      ["too short", null],
    ])("the code %j is read as %j", (typed, code) => {
      expect(normaliseCode(typed)).toBe(code);
    });

    it("finds a bridge by its code, and refuses one whose key does not match it", async () => {
      const real = ask(0x11, "breq_a", "laptop");
      const other = bridgeKey(0x22);
      // A server that relays its own key under the real bridge's code.
      server.addBridgeRequest({
        request_id: "breq_b",
        public_key: other.b64,
        fingerprint: real.fingerprint,
        label: "laptop",
      });

      const typed = real.fingerprint.toLowerCase().replace("-", " ");
      const found = await transport.bridges.find(typed);
      expect(found?.request_id).toBe("breq_a");

      const bridge = await transport.bridges.approve(
        found as NonNullable<typeof found>,
        APPROVAL_SECRET,
      );
      expect(bridge.fingerprint).toBe(real.fingerprint);
      // The review card names a proposal's bridge by the code Settings lists it by.
      const [listed] = await transport.bridges.list();
      expect(listed?.fingerprint).toBe(real.fingerprint);
      expect(server.bridges[0]?.wrapped.split(".")).toHaveLength(2);

      await expect(
        transport.bridges.approve(
          {
            request_id: "breq_b",
            public_key: other.b64,
            fingerprint: real.fingerprint,
            label: "x",
            created_at: "",
            expires_at: "",
            source_ip: null,
            from_this_address: false,
          },
          APPROVAL_SECRET,
        ),
      ).rejects.toThrow(/does not match/);
    });

    it("the fake refuses a malformed bridge id before anything else, as the server does", async () => {
      const res = await fetch("https://x/api/v1/bridges/requests/nope/approve", {
        method: "POST",
        body: JSON.stringify({
          bridge_id: "bad",
          wrapped_shared_key: "w",
          shared_key_version: 99,
        }),
      });
      expect(res.status).toBe(400);
    });

    it("is listed under the name given at approval, or the one it asked with, until it is renamed", async () => {
      const { request } = await waiting(0x31, "breq_named", "bridge on laptop");
      const bridge = await transport.bridges.approve(request, APPROVAL_SECRET, "work laptop");
      const unnamed = await approve(0x32, "breq_unnamed");
      expect([bridge.label, unnamed.label]).toEqual(["work laptop", "breq_unnamed"]);
      const listed = async () => (await transport.bridges.list()).map((b) => b.label);
      expect(await listed()).toEqual(["work laptop", "breq_unnamed"]);

      const wrapBefore = row(bridge.bridge_id).wrapped;
      const renamed = await transport.bridges.rename(bridge.bridge_id, "desk");
      expect(renamed.label).toBe("desk");
      expect(await listed()).toEqual(["desk", "breq_unnamed"]);
      // A name is plain text the server keeps: renaming seals nothing.
      expect(row(bridge.bridge_id).wrapped).toBe(wrapBefore);
      expect(server.sharedKeyVersion()).toBe(1);
    });
  });

  describe("an approve whose answer went missing says what really happened", () => {
    it("a request no longer waiting says to start the bridge again", async () => {
      const { request } = await waiting(0xd3, "breq_stale", "laptop");
      // Approved from another tab, or expired, while this page showed it.
      answers(isApprove("breq_stale"), noSuchRequest);

      const refused = await refusalOf(transport.bridges.approve(request, APPROVAL_SECRET));

      expect(refused).toMatch(/no longer waiting/);
      expect(refused).toMatch(/start the bridge again/i);
      expect(refused).not.toMatch(/no such request/);
    });

    /** An approve whose first try gets `first`, and reaches the server only as the second
     *  arrives, which the server then refuses: the request is no longer waiting. */
    async function firstTryLandsLate(first: () => Response) {
      await shared();
      const { request } = await waiting(0x6b, "breq_h");
      let land: (() => Promise<Response>) | null = null;
      intercept((method, path, body, send) => {
        if (!isApprove("breq_h")(method, path, body)) return null;
        if (land === null) {
          land = send;
          return first();
        }
        return land().then(send);
      });
      await expect(transport.bridges.approve(request, APPROVAL_SECRET)).rejects.toThrow();
      return { request, firstId: approveSent("breq_h") };
    }

    it.each([
      ["answered 503", down],
      ["with no answer", noAnswer],
    ])("an earlier try %s that landed is the bridge connected, and stays pinned", async (_first, first) => {
      const { request, firstId } = await firstTryLandsLate(first);

      const connected = await transport.bridges.approve(request, APPROVAL_SECRET);

      expect(connected).toMatchObject({ bridge_id: firstId, revoked_at: null });
      expect(await pinnedIds()).toContain(firstId);
      const other = await approve(0x6c, "breq_other");
      await transport.bridges.revoke(other.bridge_id);
      expect(row(firstId).shared_key_version).toBe(2);
    });

    it("an earlier try that may have landed, with no list to tell: it does not claim nothing was shared", async () => {
      const { request } = await firstTryLandsLate(down);
      answers(onceSent(isApprove("breq_h"), isList), noAnswer);

      const refused = await refusalOf(transport.bridges.approve(request, APPROVAL_SECRET));

      expect(refused).not.toMatch(/Nothing was shared/);
      expect(refused).toMatch(/earlier try .* may have connected/);
      expect(refused).toMatch(/Settings, Agents/);
    });

    it("an approve that lands behind a refusal is not called a disconnect", async () => {
      await shared();
      const other = await approve(0x57, "breq_other");
      const { request, k } = await waiting(0x58, "breq_p", "p");
      const slowDown = () => json(429, { code: "rate_limited", message: "slow down" });
      answers(isApprove("breq_p"), slowDown, { times: 1, lands: true });
      await expect(transport.bridges.approve(request, APPROVAL_SECRET)).rejects.toThrow();
      const landed = approveSent("breq_p");
      expect(row(landed).revoked_at).toBeNull();

      const refusal = await refusalOf(transport.bridges.revoke(other.bridge_id));

      expect(refusal).toContain(`"p" (${k.fingerprint})`);
      expect(refusal).toMatch(/tried to approve/);
      expect(refusal).not.toMatch(/A disconnect did not finish/);
      expect(await listedRow(landed)).toMatchObject({ revoke_unconfirmed: true });
      expect(wrappedFor.filter((key) => key === k.b64)).toHaveLength(1);

      await transport.bridges.revoke(landed);
      expect(server.sharedKeyVersion()).toBe(2);
    });
  });

  describe("an approve refused or denied leaves no pin a rotation would wrap for", () => {
    it.each<[string, (approving: () => Promise<unknown>) => Promise<void>]>([
      [
        "refused by the server",
        async (approving) => {
          answers(isApprove("breq_x"), noSuchRequest);
          await expect(approving()).rejects.toThrow();
        },
      ],
      [
        "refused as another account's, with the way to use it here",
        async (approving) => {
          const others = () =>
            json(409, { code: "conflict", message: "x", details: { other_account: true } });
          // Once: another try would be let through.
          answers(isApprove("breq_x"), others, { times: 1 });
          await expect(approving()).rejects.toThrow(/set up for another superstow account/);
        },
      ],
      [
        "refused, then stopped by the read before its next try",
        async (approving) => {
          const keyMoved = () =>
            json(409, { code: "conflict", message: "the key moved", details: {} });
          answers(isApprove("breq_x"), keyMoved, { times: 1 });
          const oldAccount = () =>
            json(200, {
              account_id: SECRET.accountId,
              status: "active",
              paid_through_at: null,
              last_login_at: null,
              created_at: "2026-10-10T00:00:00Z",
              shared_key_version: 0,
            });
          answers(onceSent(isApprove("breq_x"), isRead("/account")), oldAccount, { times: 1 });
          await expect(approving()).rejects.toThrow(/older/);
        },
      ],
      [
        "answered 503, then denied by the person",
        async (approving) => {
          answers(isApprove("breq_x"), down);
          await expect(approving()).rejects.toThrow();
          await transport.bridges.deny("breq_x");
        },
      ],
    ])("%s", async (_how, attempt) => {
      await shared();
      const other = await approve(0x51, "breq_other");
      const { request, k } = await waiting(0x52, "breq_x");

      await attempt(() => transport.bridges.approve(request, APPROVAL_SECRET));

      expect(await pinnedKeys()).not.toContain(k.b64);
      // The server lists it as connected after all, and goes on not insisting.
      const listedAs = approveSent("breq_x");
      server.requireExactBridges(false);
      listRow(listedAs, 0x52);
      wrappedFor.length = 0;
      await transport.bridges.revoke(other.bridge_id).catch(() => undefined);
      expect(server.sharedKeyVersion()).toBe(2);
      expect(wrappedFor).not.toContain(k.b64);
      expect(row(listedAs).wrapped).toBe("");
    });
  });

  describe("a deny", () => {
    it("of a bridge never approved stays in this browser, so no account can turn another's bridge away", async () => {
      const k = ask(0xd4, "breq_mine", "laptop");
      const before = server.calls.length;

      await transport.bridges.deny("breq_mine");

      expect(server.calls.slice(before)).toEqual([]);
      expect(await transport.bridges.find(k.fingerprint)).not.toBeNull();
    });

    it.each([
      ["that never landed sends no DELETE", { lands: false, junk: false }],
      ["that never landed runs past a document that will not open", { lands: false, junk: true }],
      ["that landed disconnects it, and the key moves", { lands: true, junk: false }],
    ])("after an approve answered 503 %s", async (_when, { lands, junk }) => {
      await shared();
      const { bridgeId } = await unansweredApprove(0x69, "breq_f", { lands });
      if (lands) expect(row(bridgeId).revoked_at).toBeNull();
      if (junk) {
        server.docs.set("access_rules", { ...docNamed("access_rules"), payload: NOT_AN_ENVELOPE });
      }

      await expect(transport.bridges.deny("breq_f")).resolves.toBe(
        lands ? "disconnected" : "denied",
      );

      expect(sent(isAnyDelete)).toHaveLength(lands ? 1 : 0);
      if (lands) expect(row(bridgeId).revoked_at).not.toBeNull();
      expect(server.sharedKeyVersion()).toBe(lands ? 2 : 1);
    });
  });

  describe("a key is connected once, and comes back only when the person approves it again", () => {
    it.each<[string, () => unknown, () => Promise<unknown>, number]>([
      ["pinned here", () => approve(0x42, "breq_first"), () => approve(0x42, "breq_again"), 0],
      [
        "pinned here, offered in another spelling",
        () => approve(0x42, "breq_first"),
        () => approveRespelt(0x42, "breq_again"),
        0,
      ],
      [
        // Nothing here can tell, so the wrap is made, and the server refuses it.
        "connected on the server and not pinned here",
        () => server.injectBridge(keyOf(0x42)),
        () => approve(0x42, "breq_again"),
        1,
      ],
    ])("a key still connected is not approved again, and no pin changes: %s", async (_where, connect, again, wraps) => {
      await shared();
      await connect();
      const before = await pins();
      wrappedFor.length = 0;

      await expect(again()).rejects.toThrow(/already connected/);

      expect(server.bridges.filter((b) => b.revoked_at === null)).toHaveLength(1);
      expect(await pins()).toEqual(before);
      expect(wrappedFor).toHaveLength(wraps);
    });

    it("a Disconnect takes the key, an approve after it brings the key back, and a Disconnect of that takes it again", async () => {
      await shared();
      const x = await approve(0x5c, "breq_x");
      await transport.bridges.revoke(x.bridge_id);
      expect(await pinnedKeys()).toEqual([]);
      wrappedFor.length = 0;

      const again = await approve(0x5c, "breq_again");

      expect(again.bridge_id).not.toBe(x.bridge_id);
      expect(wrappedFor).toEqual([keyOf(0x5c)]);
      expect(await pinnedKeys()).toEqual([keyOf(0x5c)]);
      expect(row(again.bridge_id).shared_key_version).toBe(2);
      const more = await transport.notes.createNote({ body: "y", path: "more/b" });
      await transport.folders.settings.set("more", "shared");
      expect(note(more.note_id)).toMatchObject({ access: "shared", seal_key: 2 });

      const y = await approve(0x5d, "breq_y");
      wrappedFor.length = 0;
      await transport.bridges.revoke(y.bridge_id);
      expect(server.sharedKeyVersion()).toBe(3);
      expect(wrappedFor).toEqual([keyOf(0x5c)]);
      expect(row(again.bridge_id).shared_key_version).toBe(3);

      wrappedFor.length = 0;
      await transport.bridges.revoke(again.bridge_id);
      expect(await pinnedKeys()).toEqual([]);
      expect(wrappedFor).toEqual([]);
    });

    it("disconnected in one tab and approved again in another, it is kept by the first tab's pin write", async () => {
      await shared();
      const first = await approve(0x61, "breq_k1");
      await transport.bridges.revoke(first.bridge_id);
      const tabB = await unlocked();
      await tabB.notes.list();
      const again = await approveOn(tabB, 0x61, "breq_k2");
      expect(await pinnedKeys()).toContain(keyOf(0x61));

      // Tab A writes the pins, for another bridge.
      const other = await approve(0x62, "breq_other");
      expect(await pinnedKeys()).toContain(keyOf(0x61));

      await tabB.bridges.revoke(other.bridge_id);

      expect(server.sharedKeyVersion()).toBe(3);
      expect(row(again.bridge_id).shared_key_version).toBe(3);
      tabB.lock();
    });

    /** Approved in this tab, disconnected and approved again in another. */
    async function reapprovedInAnotherTab() {
      const tabB = await unlocked();
      const first = await approve(0x75, "breq_first");
      await tabB.notes.list();
      await tabB.bridges.revoke(first.bridge_id);
      const again = await approveOn(tabB, 0x75, "breq_again");
      tabB.lock();
      return { first, again };
    }

    it.each<[string, () => ReturnType<typeof reapprovedInAnotherTab>]>([
      ["a click on the old row", reapprovedInAnotherTab],
      [
        "a click on the old row, once this tab has read the new pin",
        async () => {
          const bridges = await reapprovedInAnotherTab();
          await transport.folders.dirs.create("somewhere");
          return bridges;
        },
      ],
      [
        "a Retry of a Disconnect that had landed with no answer",
        async () => {
          const first = await approve(0x75, "breq_first");
          const unanswered = answers(isDelete(first.bridge_id), noAnswer, { lands: true });
          const unlisted = answers(isList, down);
          await expect(transport.bridges.revoke(first.bridge_id)).rejects.toThrow(PENDING);
          unanswered.stop();
          unlisted.stop();
          const tabB = await unlocked();
          await tabB.notes.list();
          const again = await approveOn(tabB, 0x75, "breq_again");
          tabB.lock();
          return { first, again };
        },
      ],
    ])("%s does not take the key the person approved again in another tab", async (_click, arrange) => {
      await shared();
      const { first, again } = await arrange();

      await transport.bridges.revoke(first.bridge_id);

      expect(await pinnedKeys()).toEqual([keyOf(0x75)]);
      expect(await listedRow(again.bridge_id)).not.toHaveProperty("revoke_unconfirmed");
      await createShared();
    });
  });

  describe("a wrap goes only to the key on a pin", () => {
    it.each<[string, (id: { kept: string; other: string }) => Promise<unknown>]>([
      [
        "a rotation wraps the pin's own key, though its row now lists another",
        async ({ kept }) => {
          row(kept).public_key = keyOf(0x83);
        },
      ],
      [
        "a revoke takes the pin off by id, though its row lists another pin's key",
        async ({ other }) => {
          row(other).public_key = keyOf(0x81);
        },
      ],
      [
        "a pin whose row has gone is dropped by the rotation, not wrapped for",
        async () => {
          const gone = await approve(0x87, "breq_gone");
          row(gone.bridge_id).revoked_at = REVOKED_AT;
        },
      ],
    ])("%s", async (_what, arrange) => {
      await shared();
      const kept = await approve(0x81, "breq_kept");
      const other = await approve(0x82, "breq_other");
      await arrange({ kept: kept.bridge_id, other: other.bridge_id });
      wrappedFor.length = 0;

      await transport.bridges.revoke(other.bridge_id);

      expect(wrappedFor).toEqual([keyOf(0x81)]);
      expect(await pinnedKeys()).toEqual([keyOf(0x81)]);
      expect(row(kept.bridge_id).shared_key_version).toBe(2);
      expect(row(other.bridge_id).shared_key_version).toBe(1);
    });

    it("a row the server added gets none, and the refusal names it as the Agents card shows it", async () => {
      await shared();
      const first = await approve(0x41, "breq_x");
      server.injectBridge(keyOf(0x42));
      wrappedFor.length = 0;

      const refused = await refusalOf(transport.bridges.revoke(first.bridge_id));

      expect(refused).toMatch(/did not approve/);
      expect(refused).toContain('"not yours" (XXXXX-XXXXX)');
      expect(refused).not.toContain("pair_injected");
      expect(row("pair_injected").wrapped).toBe("");
      expect(wrappedFor).toEqual([]);
      expect(server.sharedKeyVersion()).toBe(1);
    });

    it("a disconnected bridge's row listed under another id gets none", async () => {
      await shared();
      await approve(0x61, "breq_a");
      const victim = await approve(0x62, "breq_b");
      intercept(async (method, path, body, send) => {
        if (!isList(method, path, body)) return null;
        const rows = (await (await send()).json()) as Array<{ bridge_id: string }>;
        return json(
          200,
          rows.map((b) =>
            b.bridge_id === victim.bridge_id
              ? { ...b, bridge_id: "pair_evil", revoked_at: null }
              : b,
          ),
        );
      });
      wrappedFor.length = 0;

      await expect(transport.bridges.revoke(victim.bridge_id)).rejects.toThrow(/did not approve/);

      expect(wrappedFor).toEqual([]);
      expect(sent(isRotation)).toEqual([]);
    });
  });

  describe("a pin whose row the server lists as revoked comes off, and does not come back", () => {
    it.each<[string, (id: { gone: string; other: string }) => Promise<unknown>]>([
      [
        "with the next pin write",
        async ({ gone }) => {
          row(gone).revoked_at = REVOKED_AT;
          await approve(0x8a, "breq_next");
        },
      ],
      [
        "with the next rotation",
        async ({ gone, other }) => {
          row(gone).revoked_at = REVOKED_AT;
          await transport.bridges.revoke(other);
          expect(server.sharedKeyVersion()).toBe(2);
        },
      ],
      [
        "after a Disconnect that failed and landed later, and a reload",
        async ({ gone, other }) => {
          answers(isDelete(gone), down, { times: 1 });
          await expect(transport.bridges.revoke(gone)).rejects.toThrow();
          expect(row(gone).revoked_at).toBeNull();
          row(gone).revoked_at = REVOKED_AT;
          await reload();
          await approve(0x8a, "breq_next");
          await transport.bridges.revoke(other);
          expect(server.sharedKeyVersion()).toBe(2);
        },
      ],
    ])("%s", async (_when, drop) => {
      await shared();
      const other = await approve(0x88, "breq_other");
      const gone = await approve(0x89, "breq_gone");
      const last = await approve(0x8b, "breq_last");
      wrappedFor.length = 0;

      await drop({ gone: gone.bridge_id, other: other.bridge_id });

      expect(await pinnedIds()).not.toContain(gone.bridge_id);
      // Later the server lists it as connected again: it has no pin now.
      row(gone.bridge_id).revoked_at = null;
      await expect(transport.bridges.revoke(last.bridge_id)).rejects.toThrow(/did not approve/);
      expect(wrappedFor).not.toContain(keyOf(0x89));
      expect(row(gone.bridge_id).shared_key_version).toBe(1);
    });

    it("a list that cannot be read takes no pin off, and stops no approve", async () => {
      await shared();
      const kept = await approve(0x8b, "breq_kept");
      const { request, k } = await waiting(0x8c, "breq_new");
      answers(isList, down);

      await transport.bridges.approve(request, APPROVAL_SECRET);

      expect(await pinnedIds()).toContain(kept.bridge_id);
      expect(await pinnedKeys()).toContain(k.b64);
    });
  });

  describe("a bridges document from before pins", () => {
    const oldDoc = (keys: string[]) => sealDoc({ v: 1, shared_key_version: 1, keys });

    it("opens with no pins and its version kept: nothing is written until a pin write replaces it", async () => {
      await shared();
      const bridge = await approve(0x91, "breq_old");
      await oldDoc([keyOf(0x91)]);
      const stored = bridgesDoc();
      await reload();

      expect(await transport.notes.list()).toHaveLength(1);

      expect(bridgesDoc()).toEqual(stored);
      // Its bridge is a stranger to a rotation until it is disconnected.
      const other = await approve(0x92, "breq_new");
      expect(await pinnedKeys()).toEqual([keyOf(0x92)]);
      await expect(transport.bridges.revoke(other.bridge_id)).rejects.toThrow(/did not approve/);
      expect(wrappedFor.filter((key) => key === keyOf(0x91))).toHaveLength(1);

      await transport.bridges.revoke(bridge.bridge_id);
      expect(server.sharedKeyVersion()).toBe(2);
      expect(row(bridge.bridge_id).shared_key_version).toBe(1);
    });

    it("still holds the floor it carried", async () => {
      await shared();
      const bridge = await approve(0x93, "breq_a");
      await transport.bridges.revoke(bridge.bridge_id);
      expect(server.sharedKeyVersion()).toBe(2);
      await oldDoc([]);
      await reload();

      // Only shared writes wait: the list still reads.
      expect(await transport.folders.dirs.list()).toEqual([]);
      await expect(transport.notes.createNote({ body: "n", path: "work/n" })).rejects.toThrow(
        /older/,
      );
    });
  });

  describe("a disconnected bridge's key is never wrapped for again, whatever the server serves", () => {
    /** The DELETE of `victim` is answered 204 and never reaches the server, and the first
     *  rotation after it fails. Once the returned function is called, the next batch that
     *  is not a rotation is told one is owed. */
    async function revokeSkipped(victim: string): Promise<() => void> {
      answers(isDelete(victim), ended);
      let owe = false;
      answers((...request) => {
        if (!owe || !isBatch(...request) || isRotation(...request)) return false;
        owe = false;
        return true;
      }, rotationOwed);
      await revokeWithRotationFailing(victim);
      return () => {
        owe = true;
      };
    }

    /** The same, then the pins from before the unpin served again. */
    async function revokeSkippedThenReplayed(victim: string): Promise<() => void> {
      const beforeUnpin = bridgesDoc();
      const owe = await revokeSkipped(victim);
      await replay(beforeUnpin);
      return owe;
    }

    it.each<[string, (victim: string) => Promise<unknown>, number?]>([
      [
        "a DELETE answered and not applied",
        async (victim) => {
          answers(isDelete(victim), ended);
          await transport.bridges.revoke(victim);
        },
      ],
      [
        "a failed rotation, then the pins from before the unpin",
        async (victim) => (await revokeSkippedThenReplayed(victim))(),
        3,
      ],
      [
        "those pins across a lock in the same page",
        async (victim) => {
          const owe = await revokeSkippedThenReplayed(victim);
          transport.lock();
          await transport.unlock(SECRET);
          owe();
        },
        3,
      ],
      [
        "those pins, an approve that writes them, and a reload",
        async (victim) => {
          const owe = await revokeSkippedThenReplayed(victim);
          await approve(0x63, "breq_c");
          await reload();
          owe();
        },
      ],
      [
        "a failed rotation, then a reload",
        async (victim) => {
          const owe = await revokeSkipped(victim);
          await reload();
          await transport.notes.list();
          owe();
        },
        1,
      ],
      [
        "the document from before the revoke, at its own number, after a reload",
        async (victim) => {
          const beforeRevoke = bridgesDoc();
          await transport.bridges.revoke(victim);
          server.docs.set("bridges", { ...beforeRevoke });
          row(victim).revoked_at = null;
          answers(isBatch, rotationOwed, { times: 1 });
          await reload();
        },
      ],
      [
        "its row listed again, and a second Disconnect whose DELETE fails",
        async (victim) => {
          await transport.bridges.revoke(victim);
          row(victim).revoked_at = null;
          answers(isDelete(victim), failed);
          await expect(transport.bridges.revoke(victim)).rejects.toThrow(PENDING);
          await expect(transport.folders.settings.set("later", "shared")).rejects.toThrow(PENDING);
        },
      ],
      [
        "its row and its pin served again, and a second Disconnect with no pin to write",
        async (victim) => {
          const beforeUnpin = bridgesDoc();
          await revokeWithRotationFailing(victim);
          row(victim).revoked_at = null;
          await replay(beforeUnpin);
          await transport.bridges.revoke(victim);
          await transport.folders.settings.set("later", "shared");
        },
      ],
      [
        "its pin sealed into the current document, and a pin write",
        async (victim) => {
          await transport.bridges.revoke(victim);
          await sealDoc({
            v: 3,
            shared_key_version: 2,
            pins: [
              ...(await pins()),
              { bridge_id: victim, key: keyOf(0x62), auth: APPROVAL_SECRET },
            ],
          });
          await approve(0x64, "breq_other");
          expect(await pinnedIds()).not.toContain(victim);
        },
      ],
    ])("%s", async (_served, serve, version = 2) => {
      await shared();
      await transport.notes.createNote({ body: "y", path: "later/b" });
      const kept = await approve(0x61, "breq_a");
      const victim = await approve(0x62, "breq_b");
      // This server goes on listing the revoked bridge, so it cannot also insist
      // that a rotation wraps for every bridge it lists.
      server.requireExactBridges(false);
      const { wrapped } = row(victim.bridge_id);
      wrappedFor.length = 0;

      await serve(victim.bridge_id);
      await transport.folders.settings.set("later", "shared").catch(() => undefined);

      expect(wrappedFor).not.toContain(keyOf(0x62));
      expect(row(victim.bridge_id)).toMatchObject({ wrapped, shared_key_version: 1 });
      expect(server.sharedKeyVersion()).toBe(version);
      expect(row(kept.bridge_id).shared_key_version).toBe(version);
    });
  });

  describe("a Disconnect takes the key from every pin that holds it", () => {
    /** Its DELETE lands, and the rotation cannot: the row left holds its key. */
    async function disconnect(id: string) {
      await transport.bridges.revoke(id).catch(() => undefined);
      expect(row(id).revoked_at).not.toBeNull();
      expect(await pinnedKeys()).toEqual([keyOf(0x40)]);
    }

    it.each<[string, () => Promise<{ hidden: string; act: () => Promise<unknown> }>]>([
      [
        "two connected rows",
        async () => {
          const first = await approve(0x41, "breq_first");
          listRow("pair_second", 0x41);
          row("pair_second").label = "second";
          await sealDoc({
            v: 3,
            shared_key_version: 1,
            pins: [
              ...(await pins()),
              { bridge_id: "pair_second", key: keyOf(0x41), auth: APPROVAL_SECRET },
            ],
          });
          // The page cannot tell a real second row from a pin whose approve never
          // landed, so the key goes, and the server's refusal names the row left.
          const act = async () => {
            await expect(transport.bridges.revoke(first.bridge_id)).rejects.toThrow(/"second"/);
            expect(await pinnedKeys()).toEqual([keyOf(0x40)]);
          };
          return { hidden: "pair_second", act };
        },
      ],
      [
        "a pin left by an approve with no answer",
        async () => {
          const before = await pinnedIds();
          const left = await unansweredApprove(0x41, "breq_k", { answer: noAnswer });
          const second = await transport.bridges.approve(left.request, APPROVAL_SECRET);
          expect((await pinnedIds()).sort()).toEqual(
            [...before, left.bridgeId, second.bridge_id].sort(),
          );
          // The server kept the first POST, and lists it when the rotation reads.
          listRow(left.bridgeId, 0x41);
          return { hidden: left.bridgeId, act: () => disconnect(second.bridge_id) };
        },
      ],
      [
        "a pin approved in another spelling",
        async () => {
          const left = await unansweredApprove(0x41, "breq_a1");
          const second = await approveRespelt(0x41, "breq_a2");
          // One spelling is pinned, whatever the request said.
          expect((await pinnedKeys()).slice(1)).toEqual([keyOf(0x41), keyOf(0x41)]);
          listRow(left.bridgeId, 0x41);
          return { hidden: left.bridgeId, act: () => disconnect(second.bridge_id) };
        },
      ],
      [
        "a pin stored in another spelling",
        async () => {
          const x = await approve(0x41, "breq_x");
          const [anchor] = await pins();
          await sealDoc({
            v: 3,
            shared_key_version: 1,
            pins: [
              anchor,
              { bridge_id: "pair_respelt", key: `${keyOf(0x41)}=`, auth: APPROVAL_SECRET },
              { bridge_id: x.bridge_id, key: keyOf(0x41), auth: APPROVAL_SECRET },
            ],
          });
          listRow("pair_respelt", 0x41);
          return { hidden: "pair_respelt", act: () => disconnect(x.bridge_id) };
        },
      ],
      [
        "a pin hidden by an older document served at the click",
        async () => {
          const before = bridgesDoc();
          const left = await unansweredApprove(0x41, "breq_a1");
          const a = await approve(0x41, "breq_a2");
          const real = bridgesDoc();
          listRow(left.bridgeId, 0x41);
          // Older, and on the same shared key: nothing this page can tell from a read.
          await replay(before);
          intercept((method, path, body) => {
            if (isDelete(a.bridge_id)(method, path, body)) server.docs.set("bridges", real);
            return null;
          });
          return {
            hidden: left.bridgeId,
            act: () => transport.bridges.revoke(a.bridge_id).catch(() => undefined),
          };
        },
      ],
      [
        "a pin hidden by an older document from a reload to the click",
        async () => {
          const before = bridgesDoc();
          const left = await unansweredApprove(0x41, "breq_c");
          const a = await approve(0x41, "breq_a");
          const real = bridgesDoc();
          await replay(before);
          await reload();
          listRow(left.bridgeId, 0x41);
          intercept((method, path, body) => {
            if (isDelete(a.bridge_id)(method, path, body)) server.docs.set("bridges", real);
            return null;
          });
          return {
            hidden: left.bridgeId,
            act: () => transport.bridges.revoke(a.bridge_id).catch(() => undefined),
          };
        },
      ],
      [
        "a pin a fresh page learns of only after a first read that failed",
        async () => {
          const left = await unansweredApprove(0x41, "breq_c");
          const a = await approve(0x41, "breq_a");
          await reload();
          answers(isRead("/vault-docs"), down, { times: 1 });
          await expect(transport.bridges.revoke(a.bridge_id)).rejects.toThrow(PENDING);
          row(a.bridge_id).revoked_at = REVOKED_AT;
          listRow(left.bridgeId, 0x41);
          return { hidden: left.bridgeId, act: async () => undefined };
        },
      ],
    ])("%s", async (_which, arrange) => {
      const made = await shared();
      const anchor = await approve(0x40, "breq_anchor");
      const { hidden, act } = await arrange();
      wrappedFor.length = 0;

      await act();

      // A wrap for it would go with the next rotation, whoever asks for that.
      await createShared().catch(() => undefined);
      expect(wrappedFor).not.toContain(keyOf(0x41));
      expect(await listedRow(hidden)).toMatchObject({ revoke_unconfirmed: true });

      await transport.bridges.revoke(hidden);

      expect(server.sharedKeyVersion()).toBe(2);
      expect(note(made.note_id).seal_key).toBe(2);
      expect([...new Set(wrappedFor)]).toEqual([keyOf(0x40)]);
      expect(await pinnedKeys()).toEqual([keyOf(0x40)]);
      expect(row(anchor.bridge_id).shared_key_version).toBe(2);
      expect(await listedRow(hidden)).not.toHaveProperty("revoke_unconfirmed");
    });
  });

  describe("a Disconnect moves every shared note to the next key, wrapped for the bridges left", () => {
    it("re-seals the notes, re-wraps the rest, and the notes still read", async () => {
      const made = await transport.notes.createNote({ body: "shared body", path: "work/a" });
      await transport.folders.settings.set("work", "shared");
      const first = await approve(0x31, "breq_1");
      const second = await approve(0x32, "breq_2");
      const wrapBefore = row(second.bridge_id).wrapped;

      await transport.bridges.revoke(first.bridge_id);

      expect(server.sharedKeyVersion()).toBe(2);
      expect(note(made.note_id).seal_key).toBe(2);
      expect(row(second.bridge_id).shared_key_version).toBe(2);
      expect(row(second.bridge_id).wrapped).not.toBe(wrapBefore);
      expect((await transport.notes.readBody(made.note_id)).body).toBe("shared body");
    });

    it("another tab's DELETE landing while the rotation is on its way: it reads again and lands", async () => {
      const made = await shared();
      const gone = await approve(0x3a, "breq_gone");
      const other = await approve(0x3d, "breq_other");
      let rotations = 0;
      intercept((method, path, body) => {
        if (isRotation(method, path, body) && ++rotations === 1) {
          row(other.bridge_id).revoked_at = REVOKED_AT;
        }
        return null;
      });

      await transport.bridges.revoke(gone.bridge_id);

      expect(server.sharedKeyVersion()).toBe(2);
      expect(row(gone.bridge_id).shared_key_version).toBe(1);
      expect(row(other.bridge_id).shared_key_version).toBe(1);
      expect(note(made.note_id).snapshot.seal_key).toBe(2);
    });

    /** A rotation owed, with X still connected and pinned. */
    async function owedWithXConnected() {
      const made = await shared();
      const x = await approve(0x3a, "breq_x");
      const y = await approve(0x3b, "breq_y");
      await revokeWithRotationFailing(y.bridge_id);
      expect(row(y.bridge_id).revoked_at).not.toBeNull();
      wrappedFor.length = 0;
      return { made, x };
    }

    it.each([
      ["before it lists the bridges", () => hold(isList)],
      // The last read before it wraps.
      ["while it reads the documents", () => hold(isRead("/vault-docs"), 2)],
    ])("one clicked behind a queued rotation, %s: no wrap for it, and the Disconnect then runs", async (_when, holding) => {
      const { made, x } = await owedWithXConnected();
      const held = holding();

      const queued = refusalOf(createShared());
      await held.reached();
      const clicked = transport.bridges.revoke(x.bridge_id);
      held.release();

      expect(await queued).toMatch(/has to finish first/);
      await clicked;
      expect(wrappedFor).not.toContain(keyOf(0x3a));
      expect(row(x.bridge_id).revoked_at).not.toBeNull();
      expect(server.sharedKeyVersion()).toBe(2);
      expect(note(made.note_id).seal_key).toBe(2);
      expect(note((await createShared()).note_id).seal_key).toBe(2);
    });
  });

  describe("a server behind what this page has seen gets nothing under an older shared key", () => {
    type Served = { before: { payload: string; version: number }; revoked: string };
    /** The documents and the number from before the revoke, and the bridge back. */
    function rollBack({ before, revoked }: Served) {
      server.docs.set("bridges", { ...before });
      server.setSharedKeyVersion(1);
      row(revoked).revoked_at = null;
    }

    it.each<[string, (served: Served) => unknown, { refused?: RegExp; noNote?: boolean }?]>([
      ["it reports an older number", () => server.setSharedKeyVersion(1)],
      ["it serves the older bridges document too", rollBack],
      [
        "the same after a reload, with a note row that names the newer key",
        async (served) => {
          rollBack(served);
          await reload();
          await transport.notes.list();
        },
      ],
      [
        "the same after a reload, before anything is listed",
        async (served) => {
          rollBack(served);
          await reload();
        },
      ],
      ["the same, with no note naming the newer key", rollBack, { noNote: true }],
      [
        "it serves the older document at its own number, with the key current",
        ({ before }) => server.docs.set("bridges", { ...before }),
      ],
      [
        // Bound to its own number, so it does not open.
        "it serves the older document under the current number",
        ({ before }) => server.docs.set("bridges", { ...before, version: bridgesDoc().version }),
        { refused: /would not open/ },
      ],
    ])("%s", async (_what, serve, { refused = OLDER, noNote = false } = {}) => {
      if (!noNote) await shared();
      await approve(0x51, "breq_a");
      const victim = await approve(0x52, "breq_b");
      const before = bridgesDoc();
      await transport.bridges.revoke(victim.bridge_id);
      expect(server.sharedKeyVersion()).toBe(2);

      await serve({ before, revoked: victim.bridge_id });

      await createShared().catch(() => undefined);
      await transport.notes.createNote({ body: "after", path: "later/b" }).catch(() => undefined);
      await expect(transport.folders.settings.set("later", "shared")).rejects.toThrow(refused);
      expect(sealedUnderOne()).toEqual([]);
    });

    it("a key number with no bridges document to match it is refused, until it agrees", async () => {
      // Every write that moves the key writes the document with it, so a newer
      // key than the document names is a replay, from the first read.
      server.setSharedKeyVersion(2);
      await expect(transport.folders.settings.set("a", "shared")).rejects.toThrow(OLDER);
      server.setSharedKeyVersion(1);
      await transport.folders.settings.set("b", "shared");
    });

    it("a head from before the rotation, served again, takes no save under its key", async () => {
      const made = await shared();
      await approve(0x61, "breq_s1");
      const victim = await approve(0x62, "breq_s2");
      const before = { ...note(made.note_id).snapshot };
      await transport.bridges.revoke(victim.bridge_id);
      expect(note(made.note_id).seal_key).toBe(2);
      Object.assign(note(made.note_id), { snapshot: before, seal_key: 1 });
      const from = server.calls.length;

      const opened = await transport.notes.readBody(made.note_id, { fresh: true });
      await typeOn(made.note_id, opened).catch(() => undefined);

      expect(sealedSince(from, made.note_id)).not.toContain(1);
    });
  });

  describe("an owed rotation is paid before anything new is sealed under a shared key", () => {
    /** A shared note and two bridges, and a revoke of the second whose rotation failed. */
    async function owedAfterFailedRotation() {
      const made = await shared();
      await approve(0x81, "breq_a");
      const victim = await approve(0x82, "breq_b");
      await revokeWithRotationFailing(victim.bridge_id);
      return made;
    }

    it.each<[string, (noteId: string) => Promise<void>]>([
      [
        "a new note",
        async () => {
          const created = await createShared();
          expect(note(created.note_id).seal_key).toBe(2);
          expect(sealedUnderOne()).toEqual([]);
        },
      ],
      [
        "a save, then an accept",
        async (noteId) => {
          const opened = await transport.notes.readBody(noteId);
          const from = server.calls.length;

          await typeOn(noteId, opened).catch(() => undefined);
          expect(server.sharedKeyVersion()).toBe(2);
          await acceptEdit(noteId).catch(() => undefined);

          const sealed = sealedSince(from, noteId);
          expect(sealed.length).toBeGreaterThan(0);
          expect(sealed).not.toContain(1);
        },
      ],
      [
        "an accept, with no save first",
        async (noteId) => {
          await transport.notes.readBody(noteId);
          const from = server.calls.length;

          await acceptEdit(noteId).catch(() => undefined);

          const sealed = sealedSince(from, noteId);
          expect(sealed.length).toBeGreaterThan(0);
          expect(sealed).not.toContain(1);
        },
      ],
      [
        "sharing a folder with no notes in it",
        async () => {
          const from = server.calls.length;
          await transport.folders.settings.set("empty", "shared");
          expect(await rulesSentUnderOne(from)).toEqual([]);
        },
      ],
    ])("after a rotation that failed, though the server never asks: %s", async (_what, act) => {
      const made = await owedAfterFailedRotation();

      await act(made.note_id);

      expect(server.sharedKeyVersion()).toBe(2);
    });

    it("a new note takes its level from the rules read after the owed rotation", async () => {
      await owedAfterFailedRotation();
      const other = await unlocked();
      // Another device un-shares `work` as this tab starts the owed rotation.
      let raced = false;
      intercept(async (method, path, body) => {
        if (!raced && isList(method, path, body)) {
          raced = true;
          await asAnotherDevice(() => other.folders.settings.set("work", null));
        }
        return null;
      });

      const created = await createShared();

      expect(raced).toBe(true);
      expect(note(created.note_id)).toMatchObject({ access: "private", seal_key: 0 });
      other.lock();
    });

    /** A shared note, read, a private one, and a bridge whose Disconnect landed from
     *  another tab, or before a reload, that this page does not know of: the bridge
     *  still holds key 1. */
    async function revokedElsewhere() {
      const made = await shared();
      await transport.notes.createNote({ body: "y", path: "later/b" });
      const x = await approve(0x41, "breq_x");
      const read = await transport.notes.readBody(made.note_id, { fresh: true });
      row(x.bridge_id).revoked_at = REVOKED_AT;
      return { noteId: made.note_id, read, x };
    }

    async function renamed(noteId: string) {
      await transport.notes.updateMetadata(noteId, { path: "work/renamed" });
      const listed = (await transport.notes.list()).find((n) => n.note_id === noteId);
      expect(listed?.path).toBe("work/renamed");
    }

    it.each<[string, (e: Awaited<ReturnType<typeof revokedElsewhere>>) => Promise<void>]>([
      [
        "sharing a folder moves every shared note",
        async () => {
          await transport.folders.settings.set("later", "shared");
          expect([...server.notes.values()].map((n) => n.seal_key)).toEqual([2, 2]);
        },
      ],
      [
        "a save is refused, and lands once the note is read again",
        async ({ noteId, read }) => {
          const landed = note(noteId).snapshot.payload;

          const refusal = await typeOn(noteId, read).catch((err) => err);

          expect(refusal).toBeInstanceOf(ApiErrorResponse);
          expect((refusal as ApiErrorResponse).code).toBe("conflict");
          expect(note(noteId).snapshot.payload).not.toBe(landed);
          expect(note(noteId).snapshot.seal_key).toBe(2);

          await typeOn(noteId, await transport.notes.readBody(noteId, { fresh: true }));
          expect(note(noteId).snapshot.seal_key).toBe(2);
        },
      ],
      [
        "an accept lands under the next key",
        async ({ noteId }) => {
          await acceptEdit(noteId);
          expect(sealedSince(0, noteId).at(-1)).toBe(2);
          expect(note(noteId).snapshot.seal_key).toBe(2);
        },
      ],
      [
        "a rename of a shared note waits, and lands under the next key",
        async ({ noteId }) => {
          const { meta } = note(noteId);
          await renamed(noteId);
          expect(note(noteId).seal_key).toBe(2);
          expect(note(noteId).meta).not.toBe(meta);
          const last = sent((...r) => isBatch(...r) && !isRotation(...r)).at(-1) as {
            notes: Array<{ seal_key?: number }>;
          };
          expect(last.notes.every((n) => n.seal_key === undefined || n.seal_key === 2)).toBe(true);
        },
      ],
      [
        "a rules write waits, and the rules for bridges land under the next key",
        async () => {
          await transport.folders.settings.set("more", "shared");
          await expect(rulesForBridges(2)).resolves.toHaveLength(2);
          await expect(rulesForBridges(1)).rejects.toThrow();
        },
      ],
      [
        "the news of it costs no try: a rotation and a stale read after it still land",
        async ({ noteId }) => {
          const stale = () =>
            json(409, {
              code: "conflict",
              message: "the vault changed since it was read",
              details: { notes: [], docs: [] },
            });
          const afterRotation: Picks = (...r) =>
            isBatch(...r) && !isRotation(...r) && server.sharedKeyVersion() === 2;
          answers(afterRotation, stale, { times: 1 });
          await renamed(noteId);
        },
      ],
    ])("after a Disconnect this page does not know of: %s", async (_what, act) => {
      const arranged = await revokedElsewhere();

      await act(arranged);

      expect(server.sharedKeyVersion()).toBe(2);
      expect(row(arranged.x.bridge_id).shared_key_version).toBe(1);
    });
  });

  describe("a write that only takes sharing away does not wait for an owed rotation", () => {
    /** A bridge whose Disconnect this page has not heard of, and a stranger's row, which
     *  stops any rotation. */
    async function owedAndStopped() {
      const x = await approve(0x43, "breq_x");
      row(x.bridge_id).revoked_at = REVOKED_AT;
      server.injectBridge(keyOf(0x44));
    }

    it("an un-share lands first time, with no rotation, though none can land", async () => {
      const made = await shared();
      await owedAndStopped();

      await transport.folders.settings.set("work", null);

      expect(note(made.note_id)).toMatchObject({ access: "private", seal_key: 0 });
      expect(server.sharedKeyVersion()).toBe(1);
    });

    it("trusted to shared lands too, and the rotation writes the rules it skipped", async () => {
      await transport.folders.settings.set("work", "trusted");
      await owedAndStopped();

      await transport.folders.settings.set("work", "shared");

      expect(server.sharedKeyVersion()).toBe(1);

      // The stranger goes, and the next shared write pays the rotation.
      server.bridges.splice(server.bridges.indexOf(row("pair_injected")), 1);
      await createShared();

      expect(server.sharedKeyVersion()).toBe(2);
      expect(await rulesForBridges(2)).toEqual([
        expect.objectContaining({ folder_path: "work", access: "shared" }),
      ]);
    });

    /** A rotation owed that cannot land: one shared note's head will not open here. */
    async function stuckRotation() {
      const stuck = await shared();
      const make = (path: string) => transport.notes.createNote({ body: path, path });
      const [renaming, more, team, mine] = [
        await make("work/b"),
        await make("more/c"),
        await make("team/b"),
        await make("home/p"),
      ];
      await transport.folders.settings.set("more", "shared");
      await transport.folders.settings.set("team", "trusted");
      await approve(0xa1, "breq_a");
      const victim = await approve(0xa2, "breq_b");
      const held = note(stuck.note_id);
      held.snapshot = { ...held.snapshot, payload: NOT_AN_ENVELOPE };
      await expect(transport.bridges.revoke(victim.bridge_id)).rejects.toThrow(/did not finish/);
      return { stuck, renaming, more, team, mine };
    }

    it("while a rotation keeps failing, less sharing and private work land, with no rules under the old key", async () => {
      const { more, team, mine } = await stuckRotation();
      const from = server.calls.length;

      await transport.folders.settings.set("more", null);
      expect(note(more.note_id)).toMatchObject({ access: "private", seal_key: 0 });
      await transport.folders.settings.set("work/secret", "private");
      await transport.folders.settings.set("team", "shared");
      expect(note(team.note_id).access).toBe("shared");

      await typeOn(mine.note_id, await transport.notes.readBody(mine.note_id));
      const created = await transport.notes.createNote({ body: "new", path: "home/q" });
      expect(note(created.note_id).seal_key).toBe(0);

      expect(server.sharedKeyVersion()).toBe(1);
      expect(await rulesSentUnderOne(from)).toEqual([]);
    });

    it("meanwhile a shared create and a shared rename are refused, and Remove of the stuck note lets it finish", async () => {
      const { stuck, renaming } = await stuckRotation();
      const { meta } = note(renaming.note_id);

      await expect(createShared()).rejects.toThrow(/could not be opened/);
      await expect(
        transport.notes.updateMetadata(renaming.note_id, { path: "work/b2" }),
      ).rejects.toThrow(/could not be opened/);
      expect(note(renaming.note_id).meta).toBe(meta);

      await transport.notes.delete(stuck.note_id);
      expect(note(stuck.note_id).deleted_at).not.toBeNull();
      const made = await createShared();
      expect(server.sharedKeyVersion()).toBe(2);
      expect(note(made.note_id).seal_key).toBe(2);
    });

    it("an un-share past a rotation the server fails writes no rules under the old key", async () => {
      await shared();
      await transport.notes.createNote({ body: "z", path: "more/c" });
      await transport.folders.settings.set("more", "shared");
      await approve(0xe1, "breq_a");
      const victim = await approve(0xe2, "breq_b");
      answers(isRotation, failed);
      await expect(transport.bridges.revoke(victim.bridge_id)).rejects.toThrow(/did not finish/);
      const from = server.calls.length;

      await transport.folders.settings.set("more", null);

      expect(server.sharedKeyVersion()).toBe(1);
      expect(await rulesSentUnderOne(from)).toEqual([]);
    });
  });

  describe("a save or an accept seals under the key its note is really under", () => {
    it("a shared note read before this tab's own revoke: both go under the new key", async () => {
      const made = await shared();
      await approve(0x63, "breq_a");
      const victim = await approve(0x64, "breq_b");
      const opened = await transport.notes.readBody(made.note_id);
      await transport.bridges.revoke(victim.bridge_id);
      expect(note(made.note_id).seal_key).toBe(2);

      // The rotation moved the head, with the same text: this tab's own re-seal is
      // no conflict, and the save lands on it, under the new key.
      await typeOn(made.note_id, opened);
      await acceptEdit(made.note_id);

      expect(sealedSince(0, made.note_id)).toEqual([2, 2]);
    });

    it.each<[string, (noteId: string) => Promise<void>, number[]]>([
      [
        "a listing named for metadata that did not open under it",
        async (noteId) => {
          // Only the row names key 1; its metadata and head are still under the
          // content key. The repair batch the re-list sends is refused.
          note(noteId).seal_key = 1;
          answers(isBatch, failed);
          await transport.notes.list();
          await new Promise((r) => setTimeout(r, 20));
        },
        // Nothing is sent: the note cannot be opened.
        [],
      ],
      [
        "a head read named for a body that did not open",
        async (noteId) => {
          const junk = () =>
            json(200, {
              note_id: noteId,
              snapshot_id: "junk-snap",
              ciphertext: NOT_AN_ENVELOPE,
              seal_key: 1,
              nonce: "",
              associated_data: "",
              op_count: 0,
              created_at: "2026-10-10T00:00:00Z",
            });
          answers(isRead(`/notes/${noteId}`), junk, { times: 1 });
          // The review panel shows nothing for a body that will not open.
          await expect(transport.notes.readBody(noteId)).rejects.toThrow();
        },
        [0],
      ],
    ])("an accept does not use a key %s", async (_where, name, sealed) => {
      const target = await transport.notes.createNote({ body: "before", path: "journal/day" });
      await transport.notes.list();
      await name(target.note_id);

      await acceptEdit(target.note_id).catch(() => undefined);

      expect(sealedSince(0, target.note_id)).toEqual(sealed);
    });
  });

  describe("a Disconnect that landed moves the key, whatever it was answered", () => {
    it.each<[string, (id: string) => unknown, { told: boolean }]>([
      [
        "a gateway's 504, with the list after it showing it gone",
        (id) =>
          answers(
            isDelete(id),
            () => new Response("<html>Gateway Timeout</html>", { status: 504 }),
            { lands: true },
          ),
        { told: false },
      ],
      [
        "an error, with the list after it showing it gone",
        (id) => answers(isDelete(id), failed, { lands: true }),
        { told: false },
      ],
      [
        "an error, with the list after it failing",
        (id) => {
          answers(isDelete(id), failed, { lands: true });
          // The pin write reads the list too, before the DELETE.
          answers(onceSent(isDelete(id), isList), down, { times: 1 });
        },
        { told: true },
      ],
      [
        "204, with the list the rotation reads failing",
        (id) => answers(onceSent(isDelete(id), isList), failed, { times: 1 }),
        { told: true },
      ],
    ])("%s: nothing new goes under the key the bridge holds", async (_answer, arrange, {
      told,
    }) => {
      const made = await shared();
      const stays = await approve(0x66, "breq_a");
      const victim = await approve(0x67, "breq_b");
      const { wrapped } = row(victim.bridge_id);
      arrange(victim.bridge_id);
      wrappedFor.length = 0;

      const revoked = transport.bridges.revoke(victim.bridge_id);
      if (told) await expect(revoked).rejects.toThrow();
      else await revoked;
      // Until the rotation lands, the next shared write pays it.
      expect(server.sharedKeyVersion()).toBe(told ? 1 : 2);

      const created = await createShared();

      expect(server.sharedKeyVersion()).toBe(2);
      expect(note(created.note_id).seal_key).toBe(2);
      expect(note(made.note_id).seal_key).toBe(2);
      expect(sealedUnderOne()).toEqual([]);
      expect(wrappedFor).toEqual([keyOf(0x66)]);
      expect(row(stays.bridge_id).shared_key_version).toBe(2);
      expect(row(victim.bridge_id).wrapped).toBe(wrapped);
    });

    it("with no answer, and landing only later: the next shared write finds it gone and pays the rotation", async () => {
      const made = await shared();
      const x = await approve(0x37, "breq_x");
      const hung = answers(isDelete(x.bridge_id), noAnswer);
      await expect(transport.bridges.revoke(x.bridge_id)).rejects.toThrow(PENDING);
      hung.stop();
      row(x.bridge_id).revoked_at = REVOKED_AT;
      wrappedFor.length = 0;

      const created = await createShared();

      expect(server.sharedKeyVersion()).toBe(2);
      expect(note(made.note_id).seal_key).toBe(2);
      expect(note(created.note_id).seal_key).toBe(2);
      expect(wrappedFor).not.toContain(keyOf(0x37));
    });

    it("past a bridges document that will not open: it is sent anyway, and the key gets no wrap once that opens", async () => {
      await shared();
      const x = await approve(0x3b, "breq_x");
      const stored = bridgesDoc();
      server.docs.set("bridges", { ...stored, payload: NOT_AN_ENVELOPE });

      // The rotation waits for the document.
      await expect(transport.bridges.revoke(x.bridge_id)).rejects.toThrow(/Disconnected/);
      expect(row(x.bridge_id).revoked_at).not.toBeNull();

      server.docs.set("bridges", stored);
      wrappedFor.length = 0;
      await createShared();
      expect(server.sharedKeyVersion()).toBe(2);
      expect(wrappedFor).not.toContain(keyOf(0x3b));
    });

    it("past the day's limit on writes: it is sent anyway, and the pin comes off with the key's move once there is room", async () => {
      await shared();
      const x = await approve(0x3c, "breq_x");
      const full = answers(isBatch, () =>
        json(429, {
          code: "rate_limited",
          message: "too much",
          details: { limit: "daily_writes", retry_after_secs: 7200 },
        }),
      );

      await expect(transport.bridges.revoke(x.bridge_id)).rejects.toThrow(
        /^Disconnected\. .*limit for saving in one day.*2 hours/,
      );
      expect(row(x.bridge_id).revoked_at).not.toBeNull();
      // Nothing new is shared under the key it holds.
      await expect(createShared()).rejects.toThrow();
      expect(sealedUnderOne()).toHaveLength(1);

      full.stop();
      wrappedFor.length = 0;
      await createShared();
      expect(server.sharedKeyVersion()).toBe(2);
      expect(wrappedFor).not.toContain(keyOf(0x3c));
      expect(await pinnedKeys()).toEqual([]);
    });
  });

  describe("a Disconnect not seen to land stays pending until the person's next try lands", () => {
    type Fault = {
      readonly at: string;
      readonly start: (id: string) => { stop: () => void };
      /** How far it got: the pin came off, the DELETE was sent. */
      readonly unpinned: boolean;
      readonly deleteSent: boolean;
      /** The list goes on failing, so a shared write cannot say whether it landed. */
      readonly listFails?: true;
    };
    const both = (...faults: Array<{ stop: () => void }>) => ({
      stop: () => {
        for (const f of faults) f.stop();
      },
    });
    const READ_FAILS: Fault = {
      at: "the read of the documents before it fails",
      start: () => answers(isRead("/vault-docs"), down, { times: 1 }),
      unpinned: false,
      deleteSent: false,
    };
    const ACCOUNT_READ_FAILS: Fault = {
      at: "the read of the account before it fails",
      start: () => answers(isRead("/account"), down, { times: 1 }),
      unpinned: false,
      deleteSent: false,
    };
    const UNPIN_FAILS: Fault = {
      at: "taking the pin off fails",
      start: () => answers(isBatch, failed, { times: 1 }),
      unpinned: false,
      deleteSent: false,
    };
    const DELETE_FAILS: Fault = {
      at: "the DELETE fails",
      start: (id) => answers(isDelete(id), failed),
      unpinned: true,
      deleteSent: true,
    };
    const DELETE_REFUSED: Fault = {
      at: "the DELETE is refused",
      start: (id) => answers(isDelete(id), forbidden),
      unpinned: true,
      deleteSent: true,
    };
    const FAULTS: ReadonlyArray<Fault> = [
      READ_FAILS,
      ACCOUNT_READ_FAILS,
      UNPIN_FAILS,
      {
        at: "taking the pin off is refused, and goes on being refused",
        start: () => answers(isBatch, forbidden),
        unpinned: false,
        deleteSent: false,
      },
      {
        at: "taking the pin off lands with no answer",
        start: () => answers(isBatch, noAnswer, { times: 1, lands: true }),
        unpinned: true,
        deleteSent: false,
      },
      {
        at: "taking the pin off lands and is answered a gateway error",
        start: () =>
          answers(isBatch, () => json(504, { code: "server_error", message: "gateway timeout" }), {
            times: 1,
            lands: true,
          }),
        unpinned: true,
        deleteSent: false,
      },
      DELETE_FAILS,
      DELETE_REFUSED,
      {
        at: "the DELETE is answered that there is no such bridge, while it is still listed",
        start: (id) =>
          answers(isDelete(id), () =>
            json(404, { code: "not_found", message: "bridge not found" }),
          ),
        unpinned: true,
        deleteSent: true,
      },
      {
        at: "the DELETE gets no answer",
        start: (id) => answers(isDelete(id), noAnswer),
        unpinned: true,
        deleteSent: true,
      },
      {
        at: "the DELETE fails, and the list after it",
        start: (id) =>
          both(answers(isDelete(id), down), answers(onceSent(isDelete(id), isList), down)),
        unpinned: true,
        deleteSent: true,
        listFails: true,
      },
      {
        at: "the DELETE gets no answer, nor does any list",
        start: (id) => both(answers(isDelete(id), noAnswer), answers(isList, noAnswer)),
        unpinned: true,
        deleteSent: true,
        listFails: true,
      },
      {
        at: "the DELETE fails, and every pin write after it",
        start: (id) =>
          both(
            answers(isDelete(id), down, { times: 1 }),
            answers(onceSent(isDelete(id), isBatch), down),
          ),
        unpinned: true,
        deleteSent: true,
      },
    ];

    it.each(FAULTS.map((f) => [f.at, f] as const))("%s", async (_at, fault) => {
      const made = await shared();
      const gone = await approve(0x31, "breq_gone");
      const stays = await approve(0x32, "breq_stays");
      const { payload } = note(made.note_id).snapshot;
      wrappedFor.length = 0;
      const going = fault.start(gone.bridge_id);

      const refusal = await refusalOf(transport.bridges.revoke(gone.bridge_id));

      // In words a person can act on, not the server's or the browser's.
      expect(refusal).toMatch(/may still be connected/);
      expect(refusal).toMatch(PENDING);
      // By the name the Agents card gives it, once a list has shown it.
      if (fault.deleteSent && !fault.listFails) {
        expect(refusal).toContain(`"breq_gone" (${gone.fingerprint})`);
      }
      expect(refusal).not.toContain(gone.bridge_id);
      expect(refusal).not.toMatch(/Failed to fetch|bridge not found|gateway timeout/);
      expect(sent(isAnyDelete)).toHaveLength(fault.deleteSent ? 1 : 0);
      expect(row(gone.bridge_id).revoked_at).toBeNull();
      const left = fault.unpinned ? [keyOf(0x32)] : [keyOf(0x31), keyOf(0x32)];
      expect(await pinnedKeys()).toEqual(left);

      // Nothing new is shared, and no pin is written back.
      const written = bridgesDoc().version;
      await expect(createShared()).rejects.toThrow(
        fault.listFails ? /not been confirmed/ : PENDING,
      );
      going.stop();
      await expect(createShared()).rejects.toThrow(PENDING);
      expect([...server.notes.keys()]).toEqual([made.note_id]);
      expect(note(made.note_id).snapshot.payload).toBe(payload);
      expect(bridgesDoc().version).toBe(written);
      expect(await listedRow(gone.bridge_id)).toMatchObject({ revoke_unconfirmed: true });
      expect(await listedRow(stays.bridge_id)).not.toHaveProperty("revoke_unconfirmed");
      // Nor is its key approved again meanwhile.
      await expect(approve(0x31, "breq_again")).rejects.toThrow(PENDING);
      expect(await pinnedKeys()).toEqual(left);
      expect(bridgesDoc().version).toBe(written);
      expect(wrappedFor).toEqual([]);
      expect(server.sharedKeyVersion()).toBe(1);
      // Private work goes on.
      const mine = await transport.notes.createNote({ body: "mine", path: "diary/a" });
      expect(note(mine.note_id).seal_key).toBe(0);

      await transport.bridges.revoke(gone.bridge_id);

      expect(row(gone.bridge_id).revoked_at).not.toBeNull();
      expect(server.sharedKeyVersion()).toBe(2);
      expect(note(made.note_id).seal_key).toBe(2);
      expect(row(gone.bridge_id).shared_key_version).toBe(1);
      expect(row(stays.bridge_id).shared_key_version).toBe(2);
      expect(wrappedFor).toEqual([keyOf(0x32)]);
      expect(await pinnedKeys()).toEqual([keyOf(0x32)]);
      expect(await listedRow(gone.bridge_id)).not.toHaveProperty("revoke_unconfirmed");
      expect(note((await createShared()).note_id).seal_key).toBe(2);
    });

    it.each(
      [READ_FAILS, ACCOUNT_READ_FAILS, UNPIN_FAILS, DELETE_FAILS, DELETE_REFUSED].map(
        (f) => [f.at, f] as const,
      ),
    )("another bridge's Disconnect lands meanwhile, the key waits, and the refusal names the first: %s", async (_at, fault) => {
      await shared();
      const stays = await approve(0xc1, "breq_stays");
      const gone = await approve(0xc2, "breq_gone");
      const other = await approve(0xc3, "breq_other");
      const going = fault.start(gone.bridge_id);
      await expect(transport.bridges.revoke(gone.bridge_id)).rejects.toThrow(PENDING);
      wrappedFor.length = 0;

      const refusal = await refusalOf(transport.bridges.revoke(other.bridge_id));

      expect(refusal).toMatch(PENDING);
      expect(refusal).toContain(`"breq_gone" (${gone.fingerprint})`);
      expect(refusal).not.toContain(gone.bridge_id);
      expect(refusal).not.toContain('"breq_other"');
      expect(row(other.bridge_id).revoked_at).not.toBeNull();
      expect(server.sharedKeyVersion()).toBe(1);
      expect(wrappedFor).toEqual([]);
      expect(await pinnedKeys()).toEqual([keyOf(0xc1)]);

      going.stop();
      await transport.bridges.revoke(gone.bridge_id);

      expect(server.sharedKeyVersion()).toBe(2);
      expect(wrappedFor).toEqual([keyOf(0xc1)]);
      expect(row(gone.bridge_id).shared_key_version).toBe(1);
      expect(row(stays.bridge_id).shared_key_version).toBe(2);
    });

    it("a stranger's row whose Disconnect gets no answer: a save is told to disconnect it again", async () => {
      const made = await shared();
      const read = await transport.notes.readBody(made.note_id);
      server.injectBridge(keyOf(0x71));
      const hung = answers(isDelete("pair_injected"), noAnswer);
      await expect(transport.bridges.revoke("pair_injected")).rejects.toThrow();
      hung.stop();
      expect(await listedRow("pair_injected")).toMatchObject({ revoke_unconfirmed: true });

      const refusal = await refusalOf(typeOn(made.note_id, read));

      expect(refusal).toMatch(PENDING);
      expect(refusal).toContain('"not yours" (XXXXX-XXXXX)');
      expect(row("pair_injected").wrapped).toBe("");
      expect(wrappedFor).not.toContain(keyOf(0x71));

      await transport.bridges.revoke("pair_injected");
      expect(server.sharedKeyVersion()).toBe(2);
    });
  });

  describe("a Disconnect belongs to the account it started for", () => {
    const lockNow = (res = down()) => {
      transport.lock();
      return res;
    };

    it.each<[string, () => unknown, RegExp | typeof TransportLockedError, string[]]>([
      [
        "during the read before it",
        () => answers(isRead("/vault-docs"), lockNow, { times: 1 }),
        PENDING,
        [keyOf(0x35)],
      ],
      [
        "during the pin write, which lands",
        () => answers(isBatch, lockNow, { times: 1, lands: true }),
        TransportLockedError,
        [],
      ],
    ])("a lock %s: no DELETE, and it is pending when the account comes back", async (_when, arrange, refused, pinned) => {
      await shared();
      const kept = await approve(0x35, "breq_kept");
      arrange();
      wrappedFor.length = 0;

      await expect(transport.bridges.revoke(kept.bridge_id)).rejects.toThrow(refused);

      expect(sent(isAnyDelete)).toEqual([]);
      await transport.unlock(SECRET);
      await transport.notes.list();
      await expect(createShared()).rejects.toThrow(PENDING);
      expect(wrappedFor).toEqual([]);
      expect(await pinnedKeys()).toEqual(pinned);
      // No DELETE was ever sent, and the person's message went to a locked page.
      expect(await listedRow(kept.bridge_id)).toMatchObject({ revoke_unconfirmed: true });
    });

    it("another account's list during a hung DELETE says nothing about this one", async () => {
      await shared();
      const bridge = await approve(0x39, "breq_hung");
      let locked = false;
      const answered = answers(isDelete(bridge.bridge_id), () => {
        locked = true;
        transport.lock();
        return noAnswer();
      });
      // The next account's rows: this one's bridge is not among them.
      const listed = answers(
        (...r) => locked && isList(...r),
        () => json(200, []),
      );
      const held = hold(isDelete(bridge.bridge_id));

      const refused = refusalOf(transport.bridges.revoke(bridge.bridge_id));
      await held.reached();
      held.release();

      expect(await refused).not.toMatch(/Disconnected/);
      answered.stop();
      listed.stop();
      await transport.unlock(SECRET);
      await transport.notes.list();

      await expect(createShared()).rejects.toThrow(PENDING);

      expect(row(bridge.bridge_id).revoked_at).toBeNull();
      expect(await pinnedKeys()).not.toContain(keyOf(0x39));
    });
  });
});
