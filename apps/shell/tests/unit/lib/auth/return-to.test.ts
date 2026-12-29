/**
 * The unlock redirect guard. These rules were inlined in a route component and
 * therefore untested; extracting them made the open-redirect and loop cases
 * assertable.
 */

import { describe, expect, it } from "vitest";
import {
  DEFAULT_RETURN_TO,
  landingAfterSignIn,
  safeReturnTo,
  signinUrlReturningTo,
  unlockUrlReturningTo,
} from "@/lib/auth/return-to";

describe("safeReturnTo", () => {
  it("keeps a same-origin app path", () => {
    expect(safeReturnTo("/notes/n1")).toBe("/notes/n1");
    expect(safeReturnTo("/reviewing?filter=pending")).toBe("/reviewing?filter=pending");
  });

  it("refuses a protocol-relative path, which would be an open redirect", () => {
    expect(safeReturnTo("//evil.example/steal")).toBe(DEFAULT_RETURN_TO);
  });

  it("refuses an absolute URL", () => {
    expect(safeReturnTo("https://evil.example")).toBe(DEFAULT_RETURN_TO);
  });

  /// One auth surface now: sign-in and sign-up went with the web client, and
  /// there is no account to sign in to.
  it("refuses a return to the unlock screen, which would loop", () => {
    expect(safeReturnTo("/unlock")).toBe(DEFAULT_RETURN_TO);
    expect(safeReturnTo("/unlock?return=/unlock")).toBe(DEFAULT_RETURN_TO);
  });

  it("refuses a backslash or control character, which the URL parser would turn into //", () => {
    expect(safeReturnTo("/\\evil.example")).toBe(DEFAULT_RETURN_TO);
    expect(safeReturnTo("/\t/evil.example")).toBe(DEFAULT_RETURN_TO);
    expect(safeReturnTo("/\n/evil.example")).toBe(DEFAULT_RETURN_TO);
  });

  it("falls back when there is nothing usable", () => {
    expect(safeReturnTo(undefined)).toBe(DEFAULT_RETURN_TO);
    expect(safeReturnTo("")).toBe(DEFAULT_RETURN_TO);
    expect(safeReturnTo(["/notes/n1"])).toBe(DEFAULT_RETURN_TO);
  });
});

describe("unlockUrlReturningTo", () => {
  it("round-trips through safeReturnTo", () => {
    const here = "/reviewing?filter=pending";
    const url = unlockUrlReturningTo(here);
    expect(safeReturnTo(new URL(url, "http://x").searchParams.get("return"))).toBe(here);
  });

  it("percent-encodes the path, so a query of its own cannot escape the parameter", () => {
    // Without encoding, the `&` would read as a second parameter on the unlock
    // URL and the return path would be truncated at "/notes/n1?a=1".
    const url = unlockUrlReturningTo("/notes/n1?a=1&b=2");
    expect(url).toBe("/unlock?return=%2Fnotes%2Fn1%3Fa%3D1%26b%3D2");
    expect(new URL(url, "http://x").searchParams.get("return")).toBe("/notes/n1?a=1&b=2");
  });
});

describe("signinUrlReturningTo", () => {
  it("carries a safe path on to sign-in", () => {
    const url = signinUrlReturningTo("/notes/n1?a=1&b=2");
    expect(url).toBe("/signin?return=%2Fnotes%2Fn1%3Fa%3D1%26b%3D2");
    expect(safeReturnTo(new URL(url, "http://x").searchParams.get("return"))).toBe(
      "/notes/n1?a=1&b=2",
    );
  });

  it("drops an unsafe or missing path rather than forwarding it", () => {
    expect(signinUrlReturningTo("//evil.example")).toBe("/signin");
    expect(signinUrlReturningTo(undefined)).toBe("/signin");
    expect(signinUrlReturningTo("/unlock")).toBe("/signin");
    expect(signinUrlReturningTo("/unlock", { ended: true })).toBe("/signin?reason=ended");
  });
});

describe("landingAfterSignIn", () => {
  const notes = [
    { note_id: "n_old", updated_at: "2026-12-01T00:00:00Z" },
    { note_id: "n_new", updated_at: "2026-12-20T00:00:00Z" },
  ];

  /** Only a vault with nothing in it is new: anyone else goes back to a note
   *  they opened on this device, and only a device with none open goes to the
   *  latest note. `opened`: the last note open here, then the open tabs. */
  it.each([
    { name: "a safe return", raw: "/reviewing", opened: ["n_old"], notes, lands: "/reviewing" },
    {
      name: "the note last open here",
      raw: undefined,
      opened: ["n_old"],
      notes,
      lands: "/notes/n_old",
    },
    {
      // A note made elsewhere, say accepted from the queue, may be the latest
      // without ever being opened here.
      name: "a note open in a tab, when the last one is gone or was never recorded",
      raw: undefined,
      opened: ["n_gone", "n_old"],
      notes,
      lands: "/notes/n_old",
    },
    {
      name: "the latest note, on a device with none open",
      raw: undefined,
      opened: [],
      notes,
      lands: "/notes/n_new",
    },
    {
      name: "an unsafe return, as if none",
      raw: "//evil.example",
      opened: [],
      notes,
      lands: "/notes/n_new",
    },
    {
      name: "the welcome page, for a vault with no notes",
      raw: undefined,
      opened: [],
      notes: [],
      lands: DEFAULT_RETURN_TO,
    },
  ])("lands on $name", async ({ raw, opened, notes, lands }) => {
    expect(await landingAfterSignIn(raw, opened, async () => notes)).toBe(lands);
  });
});
