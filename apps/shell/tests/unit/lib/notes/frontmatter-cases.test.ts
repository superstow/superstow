/**
 * The bridge checks an agent's frontmatter with the same cases, so a change it
 * lets land is one the web app reads.
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { frontmatterError } from "@/lib/notes/frontmatter-yaml";

type Case = {
  readonly name: string;
  readonly frontmatter: Record<string, unknown>;
  readonly long?: { key: string; unit: string; times: number; in_list?: boolean };
  readonly ok: boolean;
};

const fixture = JSON.parse(
  readFileSync(resolve(process.cwd(), "../../fixtures/frontmatter-cases.json"), "utf8"),
) as { cases: Case[] };

describe("frontmatter the bridge and the web app agree on", () => {
  it.each(fixture.cases.map((c) => [c.name, c] as const))("%s", (_, c) => {
    const frontmatter = { ...c.frontmatter };
    if (c.long) {
      const text = c.long.unit.repeat(c.long.times);
      frontmatter[c.long.key] = c.long.in_list ? [text] : text;
    }
    expect(frontmatterError(frontmatter) === null).toBe(c.ok);
  });
});
