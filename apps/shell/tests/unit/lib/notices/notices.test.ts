/**
 * Notices: what the event stream says a bridge did, grouped into one line per
 * burst from one bridge, naming the bridge and a count and nothing from a note.
 */

import { describe, expect, it } from "vitest";
import type { WsEvent } from "@/lib/api/types";
import { bridgeUpdateText } from "@/lib/notices/bridge-update";
import {
  addNotice,
  BURST_MS,
  lowerProposals,
  type Notice,
  noticeHref,
  noticeOf,
  noticeText,
} from "@/lib/notices/notices";

const proposal = (status: "pending" | "accepted") =>
  ({ proposal_id: "prop_1", status }) as unknown as Extract<
    WsEvent,
    { type: "proposal.created" }
  >["proposal"];

let ids = 0;
const nextId = () => `n${++ids}`;

describe("noticeOf", () => {
  it("names a waiting proposal, a landed change, and a bridge coming and going", () => {
    const kind = (event: WsEvent) => noticeOf(event);
    expect(
      kind({ type: "proposal.created", bridge_id: "pair_a", proposal: proposal("pending") }),
    ).toEqual({ kind: "proposal", bridgeId: "pair_a" });
    expect(
      kind({ type: "proposal.resolved", bridge_id: "pair_a", proposal: proposal("accepted") }),
    ).toEqual({ kind: "landed", bridgeId: "pair_a" });
    expect(kind({ type: "bridge.connected", bridge_id: "pair_a" })).toEqual({
      kind: "connected",
      bridgeId: "pair_a",
    });
    expect(kind({ type: "bridge.disconnected", bridge_id: "pair_b" })).toEqual({
      kind: "disconnected",
      bridgeId: "pair_b",
    });
  });

  it("ignores what a person did: an undo or an accept names no bridge", () => {
    expect(noticeOf({ type: "proposal.created", proposal: proposal("pending") })).toBeNull();
    expect(noticeOf({ type: "proposal.resolved", proposal: proposal("accepted") })).toBeNull();
  });

  it("ignores everything else", () => {
    expect(noticeOf({ type: "note.updated", note_id: "n1" })).toBeNull();
    expect(noticeOf({ type: "vault.changed" })).toBeNull();
    expect(noticeOf({ type: "resync" })).toBeNull();
  });
});

describe("addNotice", () => {
  it("folds a burst from one bridge into one notice", () => {
    let list: ReadonlyArray<Notice> = [];
    list = addNotice(list, "proposal", "pair_a", 1_000, nextId);
    list = addNotice(list, "proposal", "pair_a", 2_000, nextId);
    list = addNotice(list, "proposal", "pair_a", 3_000, nextId);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ kind: "proposal", bridgeId: "pair_a", count: 3, at: 3_000 });
  });

  it("keeps bridges, kinds and bursts apart", () => {
    let list: ReadonlyArray<Notice> = [];
    list = addNotice(list, "proposal", "pair_a", 0, nextId);
    list = addNotice(list, "proposal", "pair_b", 0, nextId);
    list = addNotice(list, "landed", "pair_a", 0, nextId);
    list = addNotice(list, "proposal", "pair_a", BURST_MS + 1, nextId);
    expect(list.map((n) => [n.kind, n.bridgeId, n.count])).toEqual([
      ["proposal", "pair_a", 1],
      ["landed", "pair_a", 1],
      ["proposal", "pair_b", 1],
      ["proposal", "pair_a", 1],
    ]);
  });

  it("brings a grown notice back to the top", () => {
    let list: ReadonlyArray<Notice> = [];
    list = addNotice(list, "proposal", "pair_a", 0, nextId);
    list = addNotice(list, "connected", "pair_b", 10, nextId);
    list = addNotice(list, "proposal", "pair_a", 20, nextId);
    expect(list[0]).toMatchObject({ bridgeId: "pair_a", count: 2, unread: true });
    expect(list[1]).toMatchObject({ bridgeId: "pair_b", count: 1 });
  });

  it("starts a new notice once the last one was read, so its count is only what is new", () => {
    let list: ReadonlyArray<Notice> = [];
    list = addNotice(list, "proposal", "pair_a", 0, nextId);
    list = list.map((n) => ({ ...n, unread: false }));
    list = addNotice(list, "proposal", "pair_a", 20, nextId);
    expect(list.map((n) => [n.count, n.unread])).toEqual([
      [1, true],
      [1, false],
    ]);
  });

  it("keeps the list short", () => {
    let list: ReadonlyArray<Notice> = [];
    for (let i = 0; i < 40; i++) list = addNotice(list, "connected", `pair_${i}`, i, nextId);
    expect(list.length).toBeLessThanOrEqual(20);
    expect(list[0]?.bridgeId).toBe("pair_39");
  });
});

describe("lowerProposals", () => {
  // A proposal this browser declined unseen never waited, so the bell stops
  // counting it: only that bridge's unread proposal notices go down.
  it.each([
    {
      name: "one of three",
      by: 1,
      counts: [
        ["proposal", "pair_a", 2],
        ["proposal", "pair_b", 1],
        ["landed", "pair_a", 1],
      ],
    },
    {
      name: "all of them",
      by: 3,
      counts: [
        ["proposal", "pair_b", 1],
        ["landed", "pair_a", 1],
      ],
    },
  ])("lowers a bridge's waiting proposals ($name)", ({ by, counts }) => {
    let list: ReadonlyArray<Notice> = [];
    list = addNotice(list, "landed", "pair_a", 0, nextId);
    list = addNotice(list, "proposal", "pair_b", 0, nextId);
    for (const at of [0, 1, 2]) list = addNotice(list, "proposal", "pair_a", at, nextId);
    expect(lowerProposals(list, "pair_a", by).map((n) => [n.kind, n.bridgeId, n.count])).toEqual(
      counts,
    );
  });
});

describe("noticeText", () => {
  const notice = (kind: Notice["kind"], count: number): Notice => ({
    id: "n",
    kind,
    bridgeId: "pair_a",
    count,
    at: 0,
    unread: true,
  });

  it("names the bridge and a count", () => {
    expect(noticeText(notice("proposal", 3), "dev-vps")).toBe("3 proposals from dev-vps");
    expect(noticeText(notice("proposal", 1), "dev-vps")).toBe("1 proposal from dev-vps");
    expect(noticeText(notice("landed", 2), "dev-vps")).toBe(
      "2 changes from dev-vps saved to trusted notes",
    );
    expect(noticeText(notice("landed", 1), "dev-vps")).toBe(
      "1 change from dev-vps saved to a trusted note",
    );
    expect(noticeText(notice("connected", 1), "dev-vps")).toBe("dev-vps connected");
    expect(noticeText(notice("disconnected", 1), "dev-vps")).toBe("dev-vps disconnected");
  });

  it("says a bridge while its name is not known", () => {
    expect(noticeText(notice("proposal", 2), null)).toBe("2 proposals from a bridge");
    expect(noticeText(notice("connected", 1), null)).toBe("A bridge connected");
  });

  it("never re-cases a bridge's own name, even one that reads like the stand-in", () => {
    expect(noticeText(notice("connected", 1), "a bridge")).toBe("a bridge connected");
    expect(noticeText(notice("disconnected", 1), "a bridge")).toBe("a bridge disconnected");
  });

  it("sends a waiting proposal to the review queue, and a landed change to its history", () => {
    expect(noticeHref(notice("proposal", 1))).toBe("/reviewing");
    expect(noticeHref(notice("landed", 1))).toBe("/reviewing/history");
    expect(noticeHref(notice("connected", 1))).toBe("/settings#agents");
    expect(noticeHref(notice("disconnected", 1))).toBe("/settings#agents");
  });
});

describe("bridgeUpdateText", () => {
  it.each([
    [["a"], /^a is on an older version\./],
    [["a", "b"], /^a and b are on older versions\./],
    [["a", "b", "c"], /^a, b and c are/],
    [["a", "b", "c", "d"], /^a, b and 2 more are/],
  ])("names %j", (names, says) => {
    expect(bridgeUpdateText(names)).toMatch(says);
  });
});
