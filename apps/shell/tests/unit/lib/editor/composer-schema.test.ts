import { describe, expect, it } from "vitest";
import { composerSchema } from "@/lib/editor/composer-schema";
import {
  COMPOSER_SCHEMA_VERSION,
  ComposerParseError,
  docToJson,
  emptyComposerDoc,
  jsonToDoc,
} from "@/lib/editor/composer-serialise";

describe("composer schema", () => {
  it("emptyComposerDoc creates a valid doc with one paragraph", () => {
    const doc = emptyComposerDoc();
    expect(doc.type.name).toBe("doc");
    expect(doc.childCount).toBe(1);
    expect(doc.child(0).type.name).toBe("paragraph");
  });

  it("plain text round-trips through JSON serialisation", () => {
    const json = JSON.stringify({
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text: "hello world" }] }],
    });
    const doc = jsonToDoc(json);
    const back = docToJson(doc);
    const reparsed = jsonToDoc(back);
    expect(reparsed.textContent).toBe("hello world");
  });

  it("ref node round-trips with all attrs preserved", () => {
    const doc = composerSchema.node("doc", null, [
      composerSchema.node("paragraph", null, [
        composerSchema.node("ref", {
          target_note_id: "note-abc",
          section_id: "sec-1",
          display_label: "My Note",
        }),
      ]),
    ]);
    const json = docToJson(doc);
    const parsed = jsonToDoc(json);
    const refNode = parsed.child(0).child(0);
    expect(refNode.type.name).toBe("ref");
    expect(refNode.attrs.target_note_id).toBe("note-abc");
    expect(refNode.attrs.section_id).toBe("sec-1");
    expect(refNode.attrs.display_label).toBe("My Note");
  });

  it("ref node round-trips with null section_id", () => {
    const doc = composerSchema.node("doc", null, [
      composerSchema.node("paragraph", null, [
        composerSchema.node("ref", {
          target_note_id: "note-xyz",
          section_id: null,
          display_label: "Other Note",
        }),
      ]),
    ]);
    const json = docToJson(doc);
    const parsed = jsonToDoc(json);
    const refNode = parsed.child(0).child(0);
    expect(refNode.attrs.section_id).toBeNull();
  });

  it("jsonToDoc throws ComposerParseError on malformed JSON", () => {
    expect(() => jsonToDoc("not json at all {")).toThrow(ComposerParseError);
  });

  it("jsonToDoc throws ComposerParseError on unknown node type", () => {
    const bad = JSON.stringify({
      type: "doc",
      content: [{ type: "unknown_node_type_xyz" }],
    });
    expect(() => jsonToDoc(bad)).toThrow(ComposerParseError);
  });

  it("parseDOM rejects a span missing required ref attributes", () => {
    // A span without data-ref-id should not produce a ref node.
    // ProseMirror uses DOMParser internally; simulate via schema's parseDOM
    // getAttrs returning false (non-match).
    const spanSpec = composerSchema.nodes.ref.spec.parseDOM?.[0];
    expect(spanSpec).toBeDefined();
    const fakeEl = document.createElement("span");
    // Missing data-ref-id and data-display-label — getAttrs should return false
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const getAttrs = (spanSpec as unknown as { getAttrs: (el: HTMLElement) => unknown }).getAttrs;
    const attrs = getAttrs(fakeEl);
    expect(attrs).toBe(false);
  });

  it("heading node round-trips with level preserved", () => {
    const doc = composerSchema.node("doc", null, [
      composerSchema.node("heading", { level: 2 }, [composerSchema.text("Section")]),
    ]);
    const parsed = jsonToDoc(docToJson(doc));
    const h = parsed.child(0);
    expect(h.type.name).toBe("heading");
    expect(h.attrs.level).toBe(2);
    expect(h.textContent).toBe("Section");
  });

  it("heading level defaults to 1 when omitted on construction", () => {
    const h = composerSchema.node("heading", null, [composerSchema.text("x")]);
    expect(h.attrs.level).toBe(1);
  });

  it("jsonToDoc rejects an out-of-range heading level (validate guard)", () => {
    const bad = JSON.stringify({
      type: "doc",
      content: [
        {
          type: "heading",
          attrs: { level: 7 },
          content: [{ type: "text", text: "deep" }],
        },
      ],
    });
    expect(() => jsonToDoc(bad)).toThrow(ComposerParseError);
  });

  it("jsonToDoc rejects a non-integer heading level (validate guard)", () => {
    const bad = JSON.stringify({
      type: "doc",
      content: [
        {
          type: "heading",
          attrs: { level: 1.5 },
          content: [{ type: "text", text: "x" }],
        },
      ],
    });
    expect(() => jsonToDoc(bad)).toThrow(ComposerParseError);
  });

  it("code_block round-trips with multi-line text preserved", () => {
    const snippet = "function hi() {\n  return 1;\n}";
    const doc = composerSchema.node("doc", null, [
      composerSchema.node("code_block", null, [composerSchema.text(snippet)]),
    ]);
    const parsed = jsonToDoc(docToJson(doc));
    const cb = parsed.child(0);
    expect(cb.type.name).toBe("code_block");
    expect(cb.textContent).toBe(snippet);
  });

  it("code_block round-trips intact when content itself contains triple backticks", () => {
    // Markdown-about-markdown is a real use case: a prompt that includes
    // a sample of fenced markdown must survive the snapshot round-trip
    // without the inner backticks being escaped, transformed, or losing
    // line structure. The export-side fence-widen is covered separately;
    // this asserts the parse direction (jsonToDoc → docToJson → jsonToDoc)
    // is also faithful.
    const inner = "before\n```\ninside\n```\nafter";
    const original = composerSchema.node("doc", null, [
      composerSchema.node("code_block", null, [composerSchema.text(inner)]),
    ]);
    const first = jsonToDoc(docToJson(original));
    expect(first.child(0).textContent).toBe(inner);
    // Second round-trip for paranoia — confirms idempotence.
    const second = jsonToDoc(docToJson(first));
    expect(second.child(0).textContent).toBe(inner);
    // And the JSON shape is stable across rounds (no drift).
    expect(docToJson(second)).toBe(docToJson(first));
  });

  it("code_block forbids inline marks (schema-level guarantee)", () => {
    // marks: "" on the node spec means the schema refuses to construct
    // a text node carrying any marks inside this block.
    expect(() =>
      composerSchema.node("code_block", null, [
        composerSchema.text("bold-attempt", [composerSchema.mark("strong")]),
      ]),
    ).toThrow();
  });

  it("strong mark survives round-trip", () => {
    const doc = composerSchema.node("doc", null, [
      composerSchema.node("paragraph", null, [
        composerSchema.text("bold", [composerSchema.mark("strong")]),
      ]),
    ]);
    const parsed = jsonToDoc(docToJson(doc));
    const textNode = parsed.child(0).child(0);
    expect(textNode.marks[0]?.type.name).toBe("strong");
  });

  describe("schemaVersion envelope", () => {
    it("docToJson wraps the doc in the legacy v2 single-doc envelope", () => {
      // docToJson is the deprecated single-doc serialiser (the v3 body
      // serialiser is bodyToJson). It writes the v2 `{schemaVersion, doc}`
      // shape that jsonToBody migrates into the instructions slot.
      const doc = emptyComposerDoc();
      const out = JSON.parse(docToJson(doc)) as { schemaVersion: number; doc: unknown };
      expect(out.schemaVersion).toBe(2);
      expect(typeof out.doc).toBe("object");
    });

    it("jsonToDoc accepts bare PM JSON for backward compat (no envelope)", () => {
      // Snapshots written before the envelope landed are bare doc JSON.
      // Reading them must still succeed — implicit v1 treatment.
      const bare = JSON.stringify({
        type: "doc",
        content: [{ type: "paragraph", content: [{ type: "text", text: "legacy" }] }],
      });
      const doc = jsonToDoc(bare);
      expect(doc.textContent).toBe("legacy");
    });

    it("jsonToDoc accepts a versioned envelope", () => {
      const envelope = JSON.stringify({
        schemaVersion: 1,
        doc: {
          type: "doc",
          content: [{ type: "paragraph", content: [{ type: "text", text: "wrapped" }] }],
        },
      });
      const doc = jsonToDoc(envelope);
      expect(doc.textContent).toBe("wrapped");
    });

    it("jsonToDoc rejects an envelope with a schemaVersion newer than this build", () => {
      // Forward-only door: a future-version snapshot opened in this
      // build is surfaced as a structured parse error rather than the
      // generic "unknown node type" error that bare-doc parsing would
      // produce when the future doc carries a new node type.
      const envelope = JSON.stringify({
        schemaVersion: COMPOSER_SCHEMA_VERSION + 1,
        doc: { type: "doc", content: [] },
      });
      expect(() => jsonToDoc(envelope)).toThrow(ComposerParseError);
    });
  });
});
