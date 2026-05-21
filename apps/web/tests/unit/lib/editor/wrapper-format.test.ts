import { describe, expect, it } from "vitest";
import { composerSchema } from "@/lib/editor/composer-schema";
import {
  type AssembleOptions,
  assemblePrompt,
  DEFAULT_WRAPPER_FORMAT,
  type ResolvedRef,
  WRAPPER_FORMATS,
} from "@/lib/editor/wrapper-format";

// Builds a doc from a flat list of paragraph children-arrays.
function paraDoc(children: ReadonlyArray<ReadonlyArray<unknown>>) {
  return composerSchema.node(
    "doc",
    null,
    children.map((inline) =>
      // biome-ignore lint/suspicious/noExplicitAny: prosemirror Node is the runtime type
      composerSchema.node("paragraph", null, inline as any),
    ),
  );
}

function refNode(targetId: string, sectionId: string | null, label: string) {
  return composerSchema.node("ref", {
    target_note_id: targetId,
    section_id: sectionId,
    display_label: label,
  });
}

// A resolveRef that returns fixed content + path for a known id.
function fixedResolver(map: Record<string, ResolvedRef>): AssembleOptions["resolveRef"] {
  return (noteId) => map[noteId] ?? null;
}

describe("assemblePrompt — shared behaviour", () => {
  it("default wrapper format is xml", () => {
    expect(DEFAULT_WRAPPER_FORMAT).toBe("xml");
  });

  it("exposes exactly the four v1 formats", () => {
    expect([...WRAPPER_FORMATS].sort()).toEqual(["json", "markdown", "plain", "xml"]);
  });

  it("renders prose verbatim with no refs (xml format, prose only)", () => {
    const doc = paraDoc([[composerSchema.text("just some prose")]]);
    const out = assemblePrompt(doc, {
      wrapperFormat: "xml",
      resolveRef: () => null,
    });
    expect(out).toBe("just some prose");
  });

  it("degrades an unresolved ref to a @name breadcrumb in every format", () => {
    const doc = paraDoc([[composerSchema.text("see "), refNode("note-a", null, "design-doc")]]);
    for (const fmt of WRAPPER_FORMATS) {
      const out = assemblePrompt(doc, { wrapperFormat: fmt, resolveRef: () => null });
      // For json the breadcrumb shows up inside the prompt field; for the
      // inline formats it shows up directly. Either way the @name appears.
      expect(out).toContain("@design-doc");
    }
  });

  it("honours resolveName for the breadcrumb when content is unresolved", () => {
    const doc = paraDoc([[refNode("note-a", null, "old-name")]]);
    const out = assemblePrompt(doc, {
      wrapperFormat: "plain",
      resolveRef: () => null,
      resolveName: () => "new-name",
    });
    expect(out).toBe("@new-name");
  });
});

describe("assemblePrompt — XML", () => {
  it("wraps a resolved ref in a <reference> element with a path attribute", () => {
    const doc = paraDoc([[refNode("note-a", null, "design-doc")]]);
    const out = assemblePrompt(doc, {
      wrapperFormat: "xml",
      resolveRef: fixedResolver({
        "note-a": { path: "decisions/storage", content: "resolved body" },
      }),
    });
    expect(out).toBe('<reference path="decisions/storage">\nresolved body\n</reference>');
  });

  it("includes section_id as an attribute when set", () => {
    const doc = paraDoc([[refNode("note-a", "staging", "design-doc")]]);
    const out = assemblePrompt(doc, {
      wrapperFormat: "xml",
      resolveRef: fixedResolver({ "note-a": { path: "decisions/storage", content: "body" } }),
    });
    expect(out).toBe(
      '<reference path="decisions/storage" section_id="staging">\nbody\n</reference>',
    );
  });

  it("escapes angle brackets and ampersands in content so a body can't break out of the element", () => {
    const doc = paraDoc([[refNode("note-a", null, "x")]]);
    const out = assemblePrompt(doc, {
      wrapperFormat: "xml",
      resolveRef: fixedResolver({
        "note-a": { path: "p", content: "a < b && c > d </reference> tail" },
      }),
    });
    expect(out).toContain("a &lt; b &amp;&amp; c &gt; d &lt;/reference&gt; tail");
    // Exactly one real closing tag.
    expect(out.match(/<\/reference>/g)).toHaveLength(1);
  });

  it("character-references newlines/tabs in attribute values so structure survives parse", () => {
    const doc = paraDoc([[refNode("note-a", "line1\nline2", "x")]]);
    const out = assemblePrompt(doc, {
      wrapperFormat: "xml",
      resolveRef: fixedResolver({ "note-a": { path: "p", content: "b" } }),
    });
    expect(out).toContain('section_id="line1&#10;line2"');
  });

  it("escapes quotes in the path attribute", () => {
    const doc = paraDoc([[refNode("note-a", null, "x")]]);
    const out = assemblePrompt(doc, {
      wrapperFormat: "xml",
      resolveRef: fixedResolver({ "note-a": { path: 'weird"path', content: "b" } }),
    });
    expect(out).toContain('path="weird&quot;path"');
  });

  it("falls back to the display name as the path label when path is null", () => {
    const doc = paraDoc([[refNode("note-a", null, "design-doc")]]);
    const out = assemblePrompt(doc, {
      wrapperFormat: "xml",
      resolveRef: fixedResolver({ "note-a": { path: null, content: "body" } }),
    });
    expect(out).toBe('<reference path="design-doc">\nbody\n</reference>');
  });
});

describe("assemblePrompt — Markdown", () => {
  it("wraps a resolved ref as a level-2 heading + content + thematic break", () => {
    const doc = paraDoc([[refNode("note-a", null, "design-doc")]]);
    const out = assemblePrompt(doc, {
      wrapperFormat: "markdown",
      resolveRef: fixedResolver({ "note-a": { path: "decisions/storage", content: "the body" } }),
    });
    expect(out).toBe("## Reference: decisions/storage\n\nthe body\n\n---");
  });

  it("appends #section_id to the heading when set", () => {
    const doc = paraDoc([[refNode("note-a", "staging", "design-doc")]]);
    const out = assemblePrompt(doc, {
      wrapperFormat: "markdown",
      resolveRef: fixedResolver({ "note-a": { path: "decisions/storage", content: "body" } }),
    });
    expect(out).toBe("## Reference: decisions/storage#staging\n\nbody\n\n---");
  });

  it("preserves surrounding prose around the wrapped ref", () => {
    const doc = paraDoc([
      [composerSchema.text("before")],
      [refNode("note-a", null, "design-doc")],
      [composerSchema.text("after")],
    ]);
    const out = assemblePrompt(doc, {
      wrapperFormat: "markdown",
      resolveRef: fixedResolver({ "note-a": { path: "p", content: "body" } }),
    });
    expect(out).toBe("before\n\n## Reference: p\n\nbody\n\n---\n\nafter");
  });
});

describe("assemblePrompt — Plain", () => {
  it("wraps a resolved ref in textual delimiters", () => {
    const doc = paraDoc([[refNode("note-a", null, "design-doc")]]);
    const out = assemblePrompt(doc, {
      wrapperFormat: "plain",
      resolveRef: fixedResolver({ "note-a": { path: "decisions/storage", content: "body" } }),
    });
    expect(out).toBe("--- decisions/storage ---\nbody\n--- end ---");
  });

  it("includes #section_id in the delimiter when set", () => {
    const doc = paraDoc([[refNode("note-a", "staging", "design-doc")]]);
    const out = assemblePrompt(doc, {
      wrapperFormat: "plain",
      resolveRef: fixedResolver({ "note-a": { path: "p", content: "body" } }),
    });
    expect(out).toBe("--- p#staging ---\nbody\n--- end ---");
  });
});

describe("assemblePrompt — JSON", () => {
  it("emits a {prompt, references} envelope; prose uses @name placeholders", () => {
    const doc = paraDoc([[composerSchema.text("review "), refNode("note-a", null, "design-doc")]]);
    const out = assemblePrompt(doc, {
      wrapperFormat: "json",
      resolveRef: fixedResolver({ "note-a": { path: "decisions/storage", content: "the body" } }),
    });
    const parsed = JSON.parse(out) as {
      prompt: string;
      references: Array<{ path: string | null; section_id: string | null; content: string | null }>;
    };
    expect(parsed.prompt).toBe("review @design-doc");
    expect(parsed.references).toEqual([
      { path: "decisions/storage", section_id: null, content: "the body" },
    ]);
  });

  it("lists one reference entry per ref occurrence in document order", () => {
    const doc = paraDoc([[refNode("note-a", null, "a")], [refNode("note-b", "sec", "b")]]);
    const out = assemblePrompt(doc, {
      wrapperFormat: "json",
      resolveRef: fixedResolver({
        "note-a": { path: "pa", content: "ca" },
        "note-b": { path: "pb", content: "cb" },
      }),
    });
    const parsed = JSON.parse(out) as { references: Array<{ path: string; content: string }> };
    expect(parsed.references.map((r) => r.path)).toEqual(["pa", "pb"]);
  });

  it("records null content for an unresolved ref but still emits a complete entry", () => {
    const doc = paraDoc([[refNode("note-a", null, "design-doc")]]);
    const out = assemblePrompt(doc, { wrapperFormat: "json", resolveRef: () => null });
    const parsed = JSON.parse(out) as {
      prompt: string;
      references: Array<{ path: string | null; content: string | null }>;
    };
    expect(parsed.prompt).toBe("@design-doc");
    expect(parsed.references).toEqual([{ path: null, section_id: null, content: null }]);
  });

  it("produces valid JSON even when content has quotes, newlines, and backslashes", () => {
    const doc = paraDoc([[refNode("note-a", null, "x")]]);
    const nasty = 'line1\n"quoted"\n\\backslash\\ \t tab';
    const out = assemblePrompt(doc, {
      wrapperFormat: "json",
      resolveRef: fixedResolver({ "note-a": { path: "p", content: nasty } }),
    });
    // Round-trips without throwing and preserves the content exactly.
    const parsed = JSON.parse(out) as { references: Array<{ content: string }> };
    expect(parsed.references[0]?.content).toBe(nasty);
  });
});

describe("assemblePrompt — resolver safety", () => {
  it("a throwing resolveRef degrades to the breadcrumb rather than crashing copy", () => {
    const doc = paraDoc([[refNode("note-a", null, "design-doc")]]);
    const out = assemblePrompt(doc, {
      wrapperFormat: "xml",
      resolveRef: () => {
        throw new Error("boom");
      },
    });
    expect(out).toBe("@design-doc");
  });

  it("an empty target_note_id never reaches the resolver", () => {
    const doc = paraDoc([[refNode("", null, "stored")]]);
    let called = false;
    const out = assemblePrompt(doc, {
      wrapperFormat: "xml",
      resolveRef: () => {
        called = true;
        return { path: "p", content: "c" };
      },
    });
    expect(called).toBe(false);
    expect(out).toBe("@stored");
  });
});
