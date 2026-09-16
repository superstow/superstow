/**
 * Agent-written markdown becoming a composer body.
 *
 * A proposal's body is markdown, because that is what an agent writes. A
 * composer's body is a JSON envelope holding a description, a managed
 * references list, and an instructions doc. Storing the markdown verbatim
 * under `type: composer` produces a note the composer surface refuses to
 * open, so the type would be proposable and the result unusable.
 */

import { describe, expect, it } from "vitest";
import {
  composerBodyFromMarkdown,
  composerJsonFromMarkdown,
} from "@/lib/editor/composer-from-markdown";
import { jsonToBody } from "@/lib/editor/composer-serialise";

describe("composerBodyFromMarkdown", () => {
  it("produces a body the composer surface can read back", () => {
    const json = composerJsonFromMarkdown("# Review checklist\n\nCheck the **tests** first.");
    // The real gate: jsonToBody throws on anything that is not a valid
    // envelope, which is exactly what storing markdown verbatim would give it.
    const round = jsonToBody(json);
    expect(round.instructions.textContent).toContain("Review checklist");
    expect(round.instructions.textContent).toContain("Check the tests first.");
  });

  it("starts with no references, because that list is the user's", () => {
    const body = composerBodyFromMarkdown("Do the thing.");
    // An agent inventing entries here would be writing a standing order about
    // which of the user's notes get pasted into a prompt.
    expect(body.references).toEqual([]);
    expect(body.description).toBe("");
  });

  it("carries the structures the composer schema has", () => {
    const body = composerBodyFromMarkdown(
      ["## Steps", "", "- first", "- second", "", "```", "code", "```"].join("\n"),
    );
    const kinds = new Set<string>();
    body.instructions.descendants((n) => {
      kinds.add(n.type.name);
      return true;
    });
    expect(kinds.has("heading")).toBe(true);
    expect(kinds.has("bullet_list")).toBe(true);
    expect(kinds.has("code_block")).toBe(true);
  });

  it("survives markdown the composer schema cannot represent", () => {
    // The composer schema has no blockquote, rule, image or link. A token map
    // naming nodes the schema lacks throws on the first document that uses
    // one, so those tokens are filtered out rather than left to explode.
    const json = composerJsonFromMarkdown(
      ["> quoted", "", "---", "", "[a link](https://example.test)", "", "![img](x.png)"].join("\n"),
    );
    const round = jsonToBody(json);
    expect(round.instructions.textContent).toContain("quoted");
    expect(round.instructions.textContent).toContain("a link");
  });

  it("an empty proposal still yields an openable composer", () => {
    const round = jsonToBody(composerJsonFromMarkdown(""));
    expect(round.references).toEqual([]);
    // Empty and openable beats non-empty and broken.
    expect(round.instructions.type.name).toBe("doc");
  });
});
