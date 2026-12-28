import { describe, expect, it } from "vitest";
import { NetworkError } from "@/lib/api/client";
import {
  ApiErrorResponse,
  BRIDGE_LIMIT_MESSAGE,
  errorText,
  isConflict,
  isStaleDoc,
  NETWORK_MESSAGE,
  personConflict,
  personRefusal,
  STORAGE_FULL_MESSAGE,
} from "@/lib/api/errors";
import { expectAddTimeOnlyOnceOpen } from "../../../support/payments";

const server = (
  status: number,
  code: ApiErrorResponse["code"],
  message: string,
  details?: Record<string, unknown>,
) => new ApiErrorResponse(status, { code, message, ...(details ? { details } : {}) });

describe("errorText", () => {
  it("never shows a server's own words", () => {
    expect(errorText(server(409, "conflict", "row version mismatch"), "Move failed.")).toBe(
      "Move failed.",
    );
  });

  it("shows a message this app wrote for the person", () => {
    expect(errorText(personRefusal("Rename one of them first."), "Move failed.")).toBe(
      "Rename one of them first.",
    );
  });

  it("falls back for an empty message and for a thrown non-Error", () => {
    expect(errorText(new Error(""), "Move failed.")).toBe("Move failed.");
    expect(errorText("boom", "Move failed.")).toBe("Move failed.");
  });

  it("never shows the browser's words for a failed request", () => {
    // fetch rejects with a TypeError whose message is the browser's own
    // ("Failed to fetch" in Chrome, "Load failed" in Safari), wrapped or not.
    const offline = new NetworkError("/api/v1/bridges", new TypeError("Failed to fetch"));
    expect(errorText(offline, "Couldn't look up that code. Try again.")).toBe(NETWORK_MESSAGE);
    expect(errorText(new TypeError("Load failed"), "Couldn't save.")).toBe(NETWORK_MESSAGE);
  });

  it("names the plan limit instead of the fallback", () => {
    const full = server(402, "quota_exceeded", "your free storage is full");
    expect(errorText(full, "Couldn't create note.")).toBe(STORAGE_FULL_MESSAGE);
    expect(errorText(full, "Couldn't approve the bridge.", BRIDGE_LIMIT_MESSAGE)).toBe(
      BRIDGE_LIMIT_MESSAGE,
    );
    // One bridge is one computer, not one app: every app there shares it.
    expect(BRIDGE_LIMIT_MESSAGE).toMatch(/one bridge, which every app on one computer shares/);
    expectAddTimeOnlyOnceOpen(BRIDGE_LIMIT_MESSAGE);
    expectAddTimeOnlyOnceOpen(STORAGE_FULL_MESSAGE);
  });
});

describe("the daily limit on saving", () => {
  it.each([
    [40, "in about a minute"],
    [1800, "in about 30 minutes"],
    [3601, "in about 2 hours"],
    [86_400, "in about 24 hours"],
    [undefined, "later"],
  ])("with %s seconds to wait, says to try again %s", (secs, when) => {
    const details = { limit: "daily_writes", retry_after_secs: secs };
    const err = server(429, "rate_limited", "saved too much today", details);
    expect(errorText(err, "Couldn't accept the proposal.")).toContain(`Try again ${when}.`);
  });

  it.each([
    ["daily_writes", /^Your account has reached its limit/],
    ["shared_daily_writes", /^Free accounts together have reached the limit/],
  ])("%s says who reached it", (limit, said) => {
    const err = server(429, "rate_limited", "too much", { limit, retry_after_secs: 40 });
    expect(errorText(err, "Couldn't save.")).toMatch(said);
  });

  it("is not what another rate limit reads as", () => {
    const err = server(429, "rate_limited", "slow down", { retry_after_secs: 40 });
    expect(errorText(err, "Couldn't save.")).toBe("Couldn't save.");
  });
});

describe("isConflict", () => {
  it("goes by code, not status", () => {
    expect(isConflict(server(409, "conflict", "changed"))).toBe(true);
    expect(isConflict(personConflict("Read it again."))).toBe(true);
    expect(isConflict(personRefusal("Nothing was changed."))).toBe(false);
  });
});

describe("isStaleDoc", () => {
  it("needs the doc in a details.docs list on a 409", () => {
    expect(
      isStaleDoc(server(409, "conflict", "stale", { docs: ["access_rules"] }), "access_rules"),
    ).toBe(true);
    expect(
      isStaleDoc(server(409, "conflict", "stale", { docs: ["folders"] }), "access_rules"),
    ).toBe(false);
    expect(
      isStaleDoc(server(409, "conflict", "stale", { docs: "access_rules" }), "access_rules"),
    ).toBe(false);
    expect(
      isStaleDoc(server(400, "invalid_input", "x", { docs: ["access_rules"] }), "access_rules"),
    ).toBe(false);
  });
});
