/**
 * The public site's build refuses to ship without saying who runs it, where
 * the data lives and how to reach them. Other builds need none of it.
 */

import { describe, expect, it } from "vitest";
import { missingSiteSettings, REQUIRED_FOR_PUBLIC_SITE } from "../../../build/site-settings";

const complete = Object.fromEntries(REQUIRED_FOR_PUBLIC_SITE.map((name) => [name, "set"]));

describe("missingSiteSettings", () => {
  it("asks nothing of a build that is not the public site", () => {
    expect(missingSiteSettings({})).toEqual([]);
  });

  it("names every missing or blank setting for the public site", () => {
    expect(
      missingSiteSettings({
        REMSTOW_PUBLIC_SITE: "1",
        ...complete,
        VITE_HOSTING: " ",
        VITE_CONTACT: undefined,
      }),
    ).toEqual(["VITE_CONTACT", "VITE_HOSTING"]);
  });

  it("passes a public build with everything set", () => {
    expect(missingSiteSettings({ REMSTOW_PUBLIC_SITE: "1", ...complete })).toEqual([]);
  });
});
