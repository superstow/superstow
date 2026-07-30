/**
 * The unlock redirect guard. These rules were inlined in a route component and
 * therefore untested; extracting them made the open-redirect and loop cases
 * assertable.
 */

import { describe, expect, it } from "vitest";
import { DEFAULT_RETURN_TO, safeReturnTo } from "@/lib/auth/return-to";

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

  it("refuses a return to an auth surface, which would loop", () => {
    expect(safeReturnTo("/unlock")).toBe(DEFAULT_RETURN_TO);
    expect(safeReturnTo("/unlock?return=/unlock")).toBe(DEFAULT_RETURN_TO);
    expect(safeReturnTo("/signin")).toBe(DEFAULT_RETURN_TO);
    expect(safeReturnTo("/signup")).toBe(DEFAULT_RETURN_TO);
  });

  it("falls back when there is nothing usable", () => {
    expect(safeReturnTo(undefined)).toBe(DEFAULT_RETURN_TO);
    expect(safeReturnTo("")).toBe(DEFAULT_RETURN_TO);
    expect(safeReturnTo(["/notes/n1"])).toBe(DEFAULT_RETURN_TO);
  });
});
