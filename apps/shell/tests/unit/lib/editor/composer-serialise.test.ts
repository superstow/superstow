import { describe, expect, it } from "vitest";
import { composerSchema } from "@/lib/editor/composer-schema";
import {
  bodyToJson,
  COMPOSER_SCHEMA_VERSION,
  type ComposerBody,
  ComposerParseError,
  emptyComposerBody,
  jsonToBody,
} from "@/lib/editor/composer-serialise";

function docWith(text: string) {
  return composerSchema.node("doc", null, [
    composerSchema.node("paragraph", null, text.length > 0 ? [composerSchema.text(text)] : []),
  ]);
}

describe("composer body serialise (v3)", () => {
  it("emptyComposerBody has no description, no refs, an empty instructions doc", () => {
    const body = emptyComposerBody();
    expect(body.description).toBe("");
    expect(body.references).toEqual([]);
    expect(body.instructions.textContent).toBe("");
  });

  it("round-trips description, references, and instructions through v3 JSON", () => {
    const body: ComposerBody = {
      description: "A reusable bundle",
      references: [
        { target_note_id: "note-a", section_id: null, display_label: "alpha" },
        { target_note_id: "note-b", section_id: "intro", display_label: "beta" },
      ],
      instructions: docWith("draft an ADR"),
    };
    const back = jsonToBody(bodyToJson(body));
    expect(back.description).toBe("A reusable bundle");
    expect(back.references).toEqual(body.references);
    expect(back.instructions.textContent).toBe("draft an ADR");
  });

  it("writes the current schema version", () => {
    const env = JSON.parse(bodyToJson(emptyComposerBody())) as { schemaVersion: number };
    expect(env.schemaVersion).toBe(COMPOSER_SCHEMA_VERSION);
  });

  it("migrates a bare PM doc (legacy v1) into the instructions slot, losslessly", () => {
    const bare = JSON.stringify({
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text: "legacy prompt" }] }],
    });
    const body = jsonToBody(bare);
    expect(body.description).toBe("");
    expect(body.references).toEqual([]);
    expect(body.instructions.textContent).toBe("legacy prompt");
  });

  it("migrates a v2 envelope ({schemaVersion, doc}) into the instructions slot", () => {
    const v2 = JSON.stringify({
      schemaVersion: 2,
      doc: {
        type: "doc",
        content: [{ type: "paragraph", content: [{ type: "text", text: "wrapped legacy" }] }],
      },
    });
    const body = jsonToBody(v2);
    expect(body.references).toEqual([]);
    expect(body.instructions.textContent).toBe("wrapped legacy");
  });

  it("preserves inline ref nodes when migrating a legacy doc", () => {
    const legacy = JSON.stringify({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "see " },
            {
              type: "ref",
              attrs: { target_note_id: "note-x", section_id: null, display_label: "X" },
            },
          ],
        },
      ],
    });
    const body = jsonToBody(legacy);
    let refCount = 0;
    body.instructions.descendants((n) => {
      if (n.type.name === "ref") refCount++;
    });
    expect(refCount).toBe(1);
  });

  it("drops malformed reference entries defensively", () => {
    const env = JSON.stringify({
      schemaVersion: 3,
      description: "",
      references: [
        { target_note_id: "ok", section_id: null, display_label: "OK" },
        { section_id: null }, // missing target_note_id
        "garbage",
      ],
      instructions: docWith("").toJSON(),
    });
    const body = jsonToBody(env);
    expect(body.references).toEqual([
      { target_note_id: "ok", section_id: null, display_label: "OK" },
    ]);
  });

  it("normalises an empty-string section_id to null and missing label to the id", () => {
    const env = JSON.stringify({
      schemaVersion: 3,
      description: "",
      references: [{ target_note_id: "note-y", section_id: "" }],
      instructions: docWith("").toJSON(),
    });
    const body = jsonToBody(env);
    expect(body.references).toEqual([
      { target_note_id: "note-y", section_id: null, display_label: "note-y" },
    ]);
  });

  it("throws ComposerParseError on malformed JSON", () => {
    expect(() => jsonToBody("not json {")).toThrow(ComposerParseError);
  });

  it("rejects a future schema version", () => {
    const env = JSON.stringify({
      schemaVersion: COMPOSER_SCHEMA_VERSION + 1,
      description: "",
      references: [],
      instructions: docWith("").toJSON(),
    });
    expect(() => jsonToBody(env)).toThrow(ComposerParseError);
  });
});
