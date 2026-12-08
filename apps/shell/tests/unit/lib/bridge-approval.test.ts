/**
 * The approval secret in a link: out of the address before the router starts, kept
 * for this tab until the approve, and never part of what gets looked up.
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { unlockUrlReturningTo } from "@/lib/auth/return-to";
import {
  approvalSecretFor,
  captureApprovalLink,
  forgetApprovalSecret,
  isApprovalSecret,
  linkKey,
  normaliseCode,
  parseApprovalCode,
  watchApprovalLinks,
} from "@/lib/bridge-approval";

const SECRET = "7K3QZM9XWD4TPV2R";
const CODE = "KG48S-00QZX";
const OTHER = "ABCDE-FGHJK";
const OTHER_SECRET = "Z9Y8X7W6V5T4S3R2";
const HALF = "KG48S";
const OTHER_HALF = "ABCDE";

describe("a link's approval secret", () => {
  beforeEach(() => {
    forgetApprovalSecret(HALF);
    forgetApprovalSecret(OTHER_HALF);
  });
  afterEach(() => {
    vi.useRealTimers();
    window.history.replaceState(null, "", "/");
    forgetApprovalSecret(HALF);
    forgetApprovalSecret(OTHER_HALF);
  });

  const openAt = (url: string) => window.history.replaceState(null, "", url);

  // A bridge's link carries the code's first five characters; a 0.1.0 bridge's
  // carries the whole code. Either way only the first half is kept and left in
  // the address: the last five are what the person types from their terminal,
  // and whoever sent the link picks its form.
  it.each([
    ["the code's first half", "kg48s"],
    ["the whole code, from a 0.1.0 bridge", CODE],
  ])("leaves the address before anything can read it, and stays for %s", (_, linked) => {
    openAt(`/connect?code=${linked}#s=${SECRET}`);

    captureApprovalLink();

    expect(window.location.hash).toBe("");
    expect(window.location.href).not.toContain(SECRET);
    expect(window.location.search).toBe(`?code=${HALF}`);
    expect(linkKey(linked)).toBe(HALF);
    expect(approvalSecretFor(HALF)).toBe(SECRET);
    expect(approvalSecretFor(OTHER_HALF)).toBeNull();
  });

  it("a whole code in the address is cut to its first half even with no secret", () => {
    openAt(`/connect?code=${CODE}`);

    captureApprovalLink();

    expect(window.location.search).toBe(`?code=${HALF}`);
  });

  // What the privacy page promises: a secret past its ten minutes is gone from the
  // browser's storage the next time the app opens, and a damaged entry does not
  // stop the next link from being kept.
  it("is removed from storage at the next load once a request has lasted, and survives damage", () => {
    vi.useFakeTimers();
    openAt(`/connect?code=${CODE}#s=${SECRET}`);
    captureApprovalLink();
    vi.advanceTimersByTime(10 * 60_000 + 1);
    openAt("/welcome");

    watchApprovalLinks();

    expect(localStorage.getItem("superstow-bridge-approval") ?? "").not.toContain(SECRET);

    localStorage.setItem("superstow-bridge-approval", "{not json");
    openAt(`/connect?code=${OTHER}#s=${OTHER_SECRET}`);
    captureApprovalLink();
    expect(approvalSecretFor(OTHER_HALF)).toBe(OTHER_SECRET);
  });

  // Every page of this browser that comes to approve the code knows it: the tab
  // the link opened may not be the one that approves (see the approve page's
  // tests). Only for as long as a request lasts, and each code keeps its own.
  it("is kept for this browser while a request lasts, beside any other link's", () => {
    vi.useFakeTimers();
    openAt(`/connect?code=${CODE}#s=${SECRET}`);
    captureApprovalLink();
    vi.advanceTimersByTime(5 * 60_000);
    openAt(`/connect?code=${OTHER}#s=${OTHER_SECRET}`);
    captureApprovalLink();

    window.sessionStorage.clear();
    expect(approvalSecretFor(HALF)).toBe(SECRET);
    expect(approvalSecretFor(OTHER_HALF)).toBe(OTHER_SECRET);

    vi.advanceTimersByTime(5 * 60_000 + 1);
    expect(approvalSecretFor(HALF)).toBeNull();
    expect(approvalSecretFor(OTHER_HALF)).toBe(OTHER_SECRET);

    forgetApprovalSecret(OTHER_HALF);
    expect(approvalSecretFor(OTHER_HALF)).toBeNull();
  });

  it("the lock guard's return address no longer has it", () => {
    openAt(`/connect?code=${CODE}#s=${SECRET}`);
    captureApprovalLink();

    const here = `${window.location.pathname}${window.location.search}${window.location.hash}`;

    expect(unlockUrlReturningTo(here)).not.toContain(SECRET);
  });

  it("a fragment that is not a secret leaves the address too, and is not kept", () => {
    openAt(`/connect?code=${CODE}#s=short`);

    captureApprovalLink();

    expect(window.location.hash).toBe("");
    expect(approvalSecretFor(HALF)).toBeNull();
  });

  it("leaves any other fragment alone: a link to a section still lands there", () => {
    openAt("/settings#plan");

    captureApprovalLink();

    expect(window.location.hash).toBe("#plan");
  });

  it("a link pasted into a page already open leaves the address too: no load runs", async () => {
    watchApprovalLinks();
    openAt(`/connect?code=${CODE}`);

    window.location.hash = `#s=${SECRET}`;
    await vi.waitFor(() => expect(window.location.hash).toBe(""));

    expect(window.location.href).not.toContain(SECRET);
    expect(approvalSecretFor(HALF)).toBe(SECRET);
  });

  it("the router's own event finds it gone: `popstate` comes before `hashchange`", () => {
    watchApprovalLinks();
    openAt(`/connect?code=${CODE}#s=${SECRET}`);

    window.dispatchEvent(new PopStateEvent("popstate"));

    expect(window.location.hash).toBe("");
    expect(approvalSecretFor(HALF)).toBe(SECRET);
  });

  it("the page's entry takes it out before anything else runs", () => {
    const entry = readFileSync(resolve(process.cwd(), "src/entry-client.tsx"), "utf8");
    const watched = entry.indexOf("watchApprovalLinks();");
    expect(watched).toBeGreaterThan(-1);
    expect(watched).toBeLessThan(entry.indexOf("mount("));
  });

  it("a return address never carries it, whatever the location held", () => {
    expect(unlockUrlReturningTo(`/connect?code=${CODE}#s=${SECRET}`)).toBe(
      `/unlock?return=${encodeURIComponent(`/connect?code=${CODE}`)}`,
    );
    expect(unlockUrlReturningTo(`/connect#a=1&s=${SECRET}`)).not.toContain(SECRET);
    expect(unlockUrlReturningTo("/settings#plan")).toBe(
      `/unlock?return=${encodeURIComponent("/settings#plan")}`,
    );
  });
});

describe("an approval code", () => {
  it("is the fingerprint, then the secret, however it is typed", () => {
    expect(parseApprovalCode(`${CODE}-7K3Q-ZM9X-WD4T-PV2R`)).toEqual({
      fingerprint: CODE,
      secret: SECRET,
    });
    expect(parseApprovalCode("kg48s 00qzx 7k3q zm9x wd4t pv2r")).toEqual({
      fingerprint: CODE,
      secret: SECRET,
    });
  });

  it("may be the fingerprint alone, which carries no secret", () => {
    expect(parseApprovalCode(CODE)).toEqual({ fingerprint: CODE, secret: null });
  });

  it("is refused at any other length, or with a letter Crockford leaves out", () => {
    expect(parseApprovalCode(`${CODE}-7K3Q`)).toBeNull();
    expect(parseApprovalCode(`${CODE}-7K3Q-ZM9X-WD4T-PV2RA`)).toBeNull();
    expect(parseApprovalCode(`${CODE}-UUUU-UUUU-UUUU-UUUU`)).toBeNull();
    expect(parseApprovalCode("")).toBeNull();
  });

  it("is never what gets looked up, unless it is the fingerprint alone", () => {
    expect(normaliseCode(`${CODE}-7K3Q-ZM9X-WD4T-PV2R`)).toBeNull();
    expect(normaliseCode(CODE)).toBe(CODE);
  });

  it("a secret has one form", () => {
    expect(isApprovalSecret(SECRET)).toBe(true);
    expect(isApprovalSecret("")).toBe(false);
    expect(isApprovalSecret(SECRET.toLowerCase())).toBe(false);
    expect(isApprovalSecret(`${SECRET}0`)).toBe(false);
  });
});
