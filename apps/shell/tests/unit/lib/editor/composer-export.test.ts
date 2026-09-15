import { describe, expect, it } from "vitest";
import {
  docToComposerReferenceOnly,
  docToPrompt,
  refBreadcrumb,
} from "@/lib/editor/composer-export";
import { composerSchema } from "@/lib/editor/composer-schema";
import type { ComposerReference } from "@/lib/editor/composer-serialise";
import { emptyComposerDoc, jsonToDoc } from "@/lib/editor/composer-serialise";

describe("refBreadcrumb", () => {
  it("omits the anchor when sectionId is null", () => {
    expect(refBreadcrumb("design-doc", null)).toBe("@design-doc");
  });

  it("appends #sectionId when set", () => {
    expect(refBreadcrumb("design-doc", "staging")).toBe("@design-doc#staging");
  });
});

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

  it("appends #section_id to the @-syntax when a ref carries a section anchor", () => {
    // Anchor syntax matches the @-trigger's input form so a copy-paste
    // round-trip survives.
    const doc = paraDoc([
      [
        composerSchema.text("see "),
        composerSchema.node("ref", {
          target_note_id: "note-a",
          section_id: "decision",
          display_label: "design-doc",
        }),
      ],
    ]);
    expect(docToPrompt(doc)).toBe("see @design-doc#decision");
  });

  it("section_id export honours the resolver (live name + anchor)", () => {
    const doc = paraDoc([
      [
        composerSchema.node("ref", {
          target_note_id: "note-a",
          section_id: "staging",
          display_label: "old-name",
        }),
      ],
    ]);
    expect(docToPrompt(doc, { resolveName: () => "new-name" })).toBe("@new-name#staging");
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

  it("emits heading nodes with the matching number of hashes", () => {
    const headingNode = (level: number, text: string) =>
      composerSchema.node("heading", { level }, [composerSchema.text(text)]);
    const doc = composerSchema.node("doc", null, [
      headingNode(1, "Context"),
      composerSchema.node("paragraph", null, [composerSchema.text("body line")]),
      headingNode(2, "Task"),
      composerSchema.node("paragraph", null, [composerSchema.text("do the thing")]),
      headingNode(3, "Notes"),
    ]);
    expect(docToPrompt(doc)).toBe("# Context\n\nbody line\n\n## Task\n\ndo the thing\n\n### Notes");
  });

  it("collapses an empty heading to a blank block (no stray '## ')", () => {
    // A heading with no inline content shouldn't emit a bare '## '
    // delimiter — that would render as an empty section header in chat
    // surfaces. The block becomes empty and gets trimmed if trailing.
    const headingNode = (level: number) => composerSchema.node("heading", { level });
    const doc = composerSchema.node("doc", null, [
      composerSchema.node("paragraph", null, [composerSchema.text("before")]),
      headingNode(2),
      composerSchema.node("paragraph", null, [composerSchema.text("after")]),
    ]);
    expect(docToPrompt(doc)).toBe("before\n\n\n\nafter");
  });

  it("applies inline marks inside a heading (bold within `# title`)", () => {
    const doc = composerSchema.node("doc", null, [
      composerSchema.node("heading", { level: 1 }, [
        composerSchema.text("Bold ", []),
        composerSchema.text("title", [composerSchema.mark("strong")]),
      ]),
    ]);
    expect(docToPrompt(doc)).toBe("# Bold **title**");
  });

  it("renders refs inside headings via the resolver, same as paragraphs", () => {
    const doc = composerSchema.node("doc", null, [
      composerSchema.node("heading", { level: 2 }, [
        composerSchema.text("see "),
        composerSchema.node("ref", {
          target_note_id: "note-a",
          section_id: null,
          display_label: "old",
        }),
      ]),
    ]);
    expect(docToPrompt(doc, { resolveName: () => "new" })).toBe("## see @new");
  });

  it("emits a code_block as a triple-backtick fenced block", () => {
    const snippet = 'fn hi() {\n  println!("x");\n}';
    const doc = composerSchema.node("doc", null, [
      composerSchema.node("paragraph", null, [composerSchema.text("see:")]),
      composerSchema.node("code_block", null, [composerSchema.text(snippet)]),
      composerSchema.node("paragraph", null, [composerSchema.text("end")]),
    ]);
    expect(docToPrompt(doc)).toBe(`see:\n\n\`\`\`\n${snippet}\n\`\`\`\n\nend`);
  });

  it("widens the fence when the code contains a triple-backtick run", () => {
    // Per CommonMark, a fenced block must use one more backtick than
    // the longest run inside. Without this, a markdown-about-markdown
    // snippet would close the outer fence early.
    const inner = "before\n```\ninside\n```\nafter";
    const doc = composerSchema.node("doc", null, [
      composerSchema.node("code_block", null, [composerSchema.text(inner)]),
    ]);
    expect(docToPrompt(doc)).toBe(`\`\`\`\`\n${inner}\n\`\`\`\``);
  });

  it("widens further when the content has runs of four or more backticks", () => {
    const inner = "see `````` literal";
    const doc = composerSchema.node("doc", null, [
      composerSchema.node("code_block", null, [composerSchema.text(inner)]),
    ]);
    expect(docToPrompt(doc)).toBe(`\`\`\`\`\`\`\`\n${inner}\n\`\`\`\`\`\`\``);
  });

  it("emits an empty code_block as `````\\n\\n``````", () => {
    // An empty fenced block still rounds out the doc — markdown
    // surfaces render this as an empty code region. We don't collapse
    // it because the user typed ``` deliberately.
    const doc = composerSchema.node("doc", null, [composerSchema.node("code_block")]);
    expect(docToPrompt(doc)).toBe("```\n\n```");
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

describe("docToComposerReferenceOnly", () => {
  const ref = (id: string, section: string | null, label: string): ComposerReference => ({
    target_note_id: id,
    section_id: section,
    display_label: label,
  });

  it("appends a breadcrumb per managed reference after the instructions", () => {
    const instructions = paraDoc([[composerSchema.text("do the thing")]]);
    const out = docToComposerReferenceOnly(instructions, [
      ref("note-a", null, "alpha"),
      ref("note-b", "intro", "beta"),
    ]);
    expect(out).toBe("do the thing\n\n@alpha\n\n@beta#intro");
  });

  it("emits only the breadcrumbs when instructions are empty", () => {
    const out = docToComposerReferenceOnly(emptyComposerDoc(), [ref("note-a", null, "alpha")]);
    expect(out).toBe("@alpha");
  });

  it("honours resolveName for managed-ref breadcrumbs", () => {
    const out = docToComposerReferenceOnly(emptyComposerDoc(), [ref("note-a", null, "old")], {
      resolveName: () => "new",
    });
    expect(out).toBe("@new");
  });
});
