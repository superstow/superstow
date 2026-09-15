import { describe, expect, it } from "vitest";
import { composerSchema } from "@/lib/editor/composer-schema";
import { emptyComposerDoc, jsonToDoc } from "@/lib/editor/composer-serialise";
import { computeDocStats } from "@/lib/editor/doc-stats";

describe("computeDocStats", () => {
  it("returns all zeros for an empty doc", () => {
    expect(computeDocStats(emptyComposerDoc())).toEqual({ words: 0, chars: 0, refs: 0 });
  });

  it("counts words and chars for plain text", () => {
    const doc = jsonToDoc(
      JSON.stringify({
        type: "doc",
        content: [{ type: "paragraph", content: [{ type: "text", text: "hello world" }] }],
      }),
    );
    const stats = computeDocStats(doc);
    expect(stats.words).toBe(2);
    expect(stats.chars).toBe("hello world".length);
    expect(stats.refs).toBe(0);
  });

  it("counts a single word correctly", () => {
    const doc = jsonToDoc(
      JSON.stringify({
        type: "doc",
        content: [{ type: "paragraph", content: [{ type: "text", text: "lonely" }] }],
      }),
    );
    expect(computeDocStats(doc).words).toBe(1);
  });

  it("collapses repeated whitespace when counting words", () => {
    const doc = jsonToDoc(
      JSON.stringify({
        type: "doc",
        content: [
          { type: "paragraph", content: [{ type: "text", text: "  one   two   three  " }] },
        ],
      }),
    );
    expect(computeDocStats(doc).words).toBe(3);
  });

  it("counts ref nodes separately from text", () => {
    const doc = composerSchema.node("doc", null, [
      composerSchema.node("paragraph", null, [
        composerSchema.text("see "),
        composerSchema.node("ref", {
          target_note_id: "note-x",
          section_id: null,
          display_label: "Spec",
        }),
        composerSchema.text(" for details"),
      ]),
    ]);
    const stats = computeDocStats(doc);
    expect(stats.refs).toBe(1);
    // ref doesn't contribute to char/word counts — "see " + " for details"
    expect(stats.words).toBe(3); // "see", "for", "details"
  });

  it("counts multiple refs across paragraphs", () => {
    const doc = composerSchema.node("doc", null, [
      composerSchema.node("paragraph", null, [
        composerSchema.node("ref", {
          target_note_id: "note-a",
          section_id: null,
          display_label: "A",
        }),
      ]),
      composerSchema.node("paragraph", null, [
        composerSchema.node("ref", {
          target_note_id: "note-b",
          section_id: null,
          display_label: "B",
        }),
        composerSchema.node("ref", {
          target_note_id: "note-c",
          section_id: null,
          display_label: "C",
        }),
      ]),
    ]);
    expect(computeDocStats(doc).refs).toBe(3);
  });

  it("does not insert a spurious space across mark boundaries within a word", () => {
    // "foo<strong>bar</strong>baz" is one word — three text nodes split
    // by a mark boundary, not by whitespace.
    const doc = composerSchema.node("doc", null, [
      composerSchema.node("paragraph", null, [
        composerSchema.text("foo"),
        composerSchema.text("bar", [composerSchema.mark("strong")]),
        composerSchema.text("baz"),
      ]),
    ]);
    const stats = computeDocStats(doc);
    expect(stats.words).toBe(1);
    expect(stats.chars).toBe("foobarbaz".length);
  });

  it("excludes code_block text from the word count (chars stays inclusive)", () => {
    // A code sample shouldn't read as N prose-words in a prompt-length
    // estimate, but the byte cost is still real for context budget so
    // chars stay inclusive.
    const code = 'fn hi() {\n  println!("hello");\n}';
    const doc = composerSchema.node("doc", null, [
      composerSchema.node("paragraph", null, [composerSchema.text("see the snippet")]),
      composerSchema.node("code_block", null, [composerSchema.text(code)]),
      composerSchema.node("paragraph", null, [composerSchema.text("end")]),
    ]);
    const stats = computeDocStats(doc);
    // Prose words: "see", "the", "snippet", "end" → 4. Code tokens
    // (println, fn, hi, hello, etc.) do not contribute.
    expect(stats.words).toBe(4);
    // Chars cover the whole doc including the code text — explicit
    // total: "see the snippet" + "\n" + code + "\n" + "end".
    expect(stats.chars).toBe("see the snippet".length + 1 + code.length + 1 + "end".length);
  });

  it("aggregates text across multiple paragraphs", () => {
    const doc = jsonToDoc(
      JSON.stringify({
        type: "doc",
        content: [
          { type: "paragraph", content: [{ type: "text", text: "first paragraph" }] },
          { type: "paragraph", content: [{ type: "text", text: "second one" }] },
        ],
      }),
    );
    const stats = computeDocStats(doc);
    expect(stats.words).toBe(4);
  });
});
