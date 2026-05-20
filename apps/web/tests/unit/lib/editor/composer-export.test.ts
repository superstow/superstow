import { describe, expect, it } from "vitest";
import { docToPrompt } from "@/lib/editor/composer-export";
import { composerSchema } from "@/lib/editor/composer-schema";
import { emptyComposerDoc, jsonToDoc } from "@/lib/editor/composer-serialise";

function paraDoc(children: ReadonlyArray<ReadonlyArray<unknown>>) {
  // Helper: each inner array is a paragraph's children.
  return composerSchema.node(
    "doc",
    null,
    children.map((inline) =>
      composerSchema.node(
        "paragraph",
        null,
        // biome-ignore lint/suspicious/noExplicitAny: prosemirror Node is the runtime type
        inline as any,
      ),
    ),
  );
}

describe("docToPrompt", () => {
  it("returns empty string for an empty doc", () => {
    expect(docToPrompt(emptyComposerDoc())).toBe("");
  });

  it("emits a single paragraph as plain text", () => {
    const doc = jsonToDoc(
      JSON.stringify({
        type: "doc",
        content: [{ type: "paragraph", content: [{ type: "text", text: "hello world" }] }],
      }),
    );
    expect(docToPrompt(doc)).toBe("hello world");
  });

  it("separates paragraphs with a blank line", () => {
    const doc = jsonToDoc(
      JSON.stringify({
        type: "doc",
        content: [
          { type: "paragraph", content: [{ type: "text", text: "first" }] },
          { type: "paragraph", content: [{ type: "text", text: "second" }] },
        ],
      }),
    );
    expect(docToPrompt(doc)).toBe("first\n\nsecond");
  });

  it("drops trailing empty paragraphs", () => {
    const doc = jsonToDoc(
      JSON.stringify({
        type: "doc",
        content: [
          { type: "paragraph", content: [{ type: "text", text: "content" }] },
          { type: "paragraph" },
          { type: "paragraph" },
        ],
      }),
    );
    expect(docToPrompt(doc)).toBe("content");
  });

  it("preserves intentional blank paragraphs between content", () => {
    const doc = jsonToDoc(
      JSON.stringify({
        type: "doc",
        content: [
          { type: "paragraph", content: [{ type: "text", text: "a" }] },
          { type: "paragraph" },
          { type: "paragraph", content: [{ type: "text", text: "b" }] },
        ],
      }),
    );
    expect(docToPrompt(doc)).toBe("a\n\n\n\nb");
  });

  it("renders ref nodes as @display_label", () => {
    const doc = paraDoc([
      [
        composerSchema.text("see "),
        composerSchema.node("ref", {
          target_note_id: "note-a",
          section_id: null,
          display_label: "design-doc",
        }),
        composerSchema.text(" for context"),
      ],
    ]);
    expect(docToPrompt(doc)).toBe("see @design-doc for context");
  });

  it("uses resolveName for ref labels when provided (overrides stored display_label)", () => {
    const doc = paraDoc([
      [
        composerSchema.text("see "),
        composerSchema.node("ref", {
          target_note_id: "note-a",
          section_id: null,
          display_label: "old-name",
        }),
      ],
    ]);
    const resolveName = (id: string) => (id === "note-a" ? "new-name" : null);
    expect(docToPrompt(doc, { resolveName })).toBe("see @new-name");
  });

  it("falls back to stored display_label when resolveName throws", () => {
    // A misbehaving resolver must not break clipboard copy. The chip's
    // authored display_label is always present and acts as the safety
    // net.
    const doc = paraDoc([
      [
        composerSchema.node("ref", {
          target_note_id: "note-a",
          section_id: null,
          display_label: "safe-fallback",
        }),
      ],
    ]);
    const resolveName = () => {
      throw new Error("boom");
    };
    expect(docToPrompt(doc, { resolveName })).toBe("@safe-fallback");
  });

  it("ignores resolveName when target_note_id is empty (malformed chip)", () => {
    // A chip with an empty target_note_id should never hit the resolver;
    // an accidental "" entry in the cache would otherwise win silently.
    const doc = paraDoc([
      [
        composerSchema.node("ref", {
          target_note_id: "",
          section_id: null,
          display_label: "stored",
        }),
      ],
    ]);
    let called = false;
    const resolveName = () => {
      called = true;
      return "should-not-win";
    };
    expect(docToPrompt(doc, { resolveName })).toBe("@stored");
    expect(called).toBe(false);
  });

  it("handles multiple refs in one paragraph with mixed hits and misses", () => {
    const doc = paraDoc([
      [
        composerSchema.node("ref", {
          target_note_id: "note-a",
          section_id: null,
          display_label: "old-a",
        }),
        composerSchema.text(" then "),
        composerSchema.node("ref", {
          target_note_id: "note-b",
          section_id: null,
          display_label: "old-b",
        }),
      ],
    ]);
    const resolveName = (id: string) => (id === "note-a" ? "new-a" : null);
    expect(docToPrompt(doc, { resolveName })).toBe("@new-a then @old-b");
  });

  it("falls back to stored display_label when resolveName returns null", () => {
    const doc = paraDoc([
      [
        composerSchema.node("ref", {
          target_note_id: "note-missing",
          section_id: null,
          display_label: "fallback-label",
        }),
      ],
    ]);
    const resolveName = () => null;
    expect(docToPrompt(doc, { resolveName })).toBe("@fallback-label");
  });

  it("emits strong / em / code marks as markdown delimiters", () => {
    const doc = paraDoc([
      [
        composerSchema.text("bold", [composerSchema.mark("strong")]),
        composerSchema.text(" "),
        composerSchema.text("italic", [composerSchema.mark("em")]),
        composerSchema.text(" "),
        composerSchema.text("monospace", [composerSchema.mark("code")]),
      ],
    ]);
    expect(docToPrompt(doc)).toBe("**bold** *italic* `monospace`");
  });

  it("emits only backticks when code is combined with other marks", () => {
    // Code spans don't compose with **/_ in markdown: `*code*` inside ** would
    // render as literal asterisks. Visual intent is monospace — drop the rest.
    const doc = paraDoc([
      [
        composerSchema.text("snippet", [
          composerSchema.mark("code"),
          composerSchema.mark("strong"),
          composerSchema.mark("em"),
        ]),
      ],
    ]);
    expect(docToPrompt(doc)).toBe("`snippet`");
  });

  it("combines marks deterministically (strongest emphasis on outside)", () => {
    const doc = paraDoc([
      [composerSchema.text("x", [composerSchema.mark("strong"), composerSchema.mark("em")])],
    ]);
    // strong wraps em wraps text → **_x_** style as `*` + `**` → ***x***
    expect(docToPrompt(doc)).toBe("***x***");
  });

  it("does not insert spurious whitespace across mark boundaries within a word", () => {
    const doc = paraDoc([
      [
        composerSchema.text("foo"),
        composerSchema.text("bar", [composerSchema.mark("strong")]),
        composerSchema.text("baz"),
      ],
    ]);
    expect(docToPrompt(doc)).toBe("foo**bar**baz");
  });

  it("handles a doc that is only a ref", () => {
    const doc = paraDoc([
      [
        composerSchema.node("ref", {
          target_note_id: "note-x",
          section_id: null,
          display_label: "Lone",
        }),
      ],
    ]);
    expect(docToPrompt(doc)).toBe("@Lone");
  });
});
