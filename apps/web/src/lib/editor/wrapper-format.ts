import type { Node } from "prosemirror-model";
import {
  type ExportOptions,
  type RefRenderer,
  refBreadcrumb,
  renderDocBlocks,
  resolveRefName,
  trimTrailingEmpty,
} from "./composer-export";

/**
 * The four content-inlining wrapper formats. Each wraps every resolved
 * `ref` in the prompt at copy/export time; the user picks whichever
 * shape suits their target model. mondview holds no opinion about which
 * model prefers which format — the choice is the user's.
 *
 * Distinct from the reference-only breadcrumb form (`docToPrompt`),
 * which inlines no content and is the basis for "copy without content".
 */
export type WrapperFormat = "xml" | "markdown" | "json" | "plain";

export const WRAPPER_FORMATS: ReadonlyArray<WrapperFormat> = ["xml", "markdown", "json", "plain"];

/** Default per the composer scope spec — XML is the most structurally explicit. */
export const DEFAULT_WRAPPER_FORMAT: WrapperFormat = "xml";

export const WRAPPER_FORMAT_LABELS: Record<WrapperFormat, string> = {
  xml: "XML wrappers",
  markdown: "Markdown sections",
  json: "JSON envelope",
  plain: "Plain delimiters",
};

/**
 * What the caller knows about a ref's target, beyond the node attrs.
 * `path` populates the wrapper's routing label; `content` is the
 * resolved body to inline. A null `content` means the ref isn't
 * resolved yet (loading / not-found / unreadable) — the renderer
 * degrades to the `@name` breadcrumb so copy always produces something
 * coherent rather than an empty wrapper.
 */
export type ResolvedRef = {
  readonly path: string | null;
  readonly content: string | null;
};

export type AssembleOptions = ExportOptions & {
  readonly wrapperFormat: WrapperFormat;
  readonly resolveRef: (targetNoteId: string, sectionId: string | null) => ResolvedRef | null;
};

/**
 * Assembles the doc into a prompt string using the chosen wrapper
 * format. Prose, headings, marks, and code blocks render exactly as
 * `docToPrompt` renders them (shared walker); only the `ref` nodes
 * differ — each is replaced by its wrapped resolved content (or, when
 * unresolved, the `@name` breadcrumb).
 */
export function assemblePrompt(doc: Node, opts: AssembleOptions): string {
  if (opts.wrapperFormat === "json") return assembleJson(doc, opts);
  return trimTrailingEmpty(renderDocBlocks(doc, inlineRefRenderer(opts))).join("\n\n");
}

function inlineRefRenderer(opts: AssembleOptions): RefRenderer {
  return (ref) => {
    const name = resolveRefName(ref.targetId, ref.storedLabel, opts);
    const breadcrumb = refBreadcrumb(name, ref.sectionId);
    const resolved = safeResolveRef(opts, ref.targetId, ref.sectionId);
    if (!resolved || resolved.content === null) return breadcrumb;
    const label = resolved.path ?? name;
    switch (opts.wrapperFormat) {
      case "xml":
        return xmlWrap(label, ref.sectionId, resolved.content);
      case "markdown":
        return markdownWrap(label, ref.sectionId, resolved.content);
      case "plain":
        return plainWrap(label, ref.sectionId, resolved.content);
      default:
        return breadcrumb;
    }
  };
}

function assembleJson(doc: Node, opts: AssembleOptions): string {
  // JSON departs from inline substitution: the prose (with `@name`
  // breadcrumbs) goes in `prompt`, and each ref's resolved content is
  // collected into `references` in document order.
  const references: Array<{
    path: string | null;
    section_id: string | null;
    content: string | null;
  }> = [];
  const renderRef: RefRenderer = (ref) => {
    const name = resolveRefName(ref.targetId, ref.storedLabel, opts);
    const resolved = safeResolveRef(opts, ref.targetId, ref.sectionId);
    references.push({
      path: resolved?.path ?? null,
      section_id: ref.sectionId,
      content: resolved?.content ?? null,
    });
    return refBreadcrumb(name, ref.sectionId);
  };
  const prompt = trimTrailingEmpty(renderDocBlocks(doc, renderRef)).join("\n\n");
  return JSON.stringify({ prompt, references }, null, 2);
}

function safeResolveRef(
  opts: AssembleOptions,
  targetId: string,
  sectionId: string | null,
): ResolvedRef | null {
  if (!targetId) return null;
  try {
    return opts.resolveRef(targetId, sectionId);
  } catch {
    // Clipboard path: a misbehaving resolver must not break copy.
    return null;
  }
}

function xmlWrap(label: string, sectionId: string | null, content: string): string {
  const attrs = sectionId
    ? `path="${escapeXmlAttr(label)}" section_id="${escapeXmlAttr(sectionId)}"`
    : `path="${escapeXmlAttr(label)}"`;
  // Content is escaped for `<`, `>`, `&` so a body containing literal
  // angle brackets (or a stray `</reference>`) can't break out of the
  // wrapping element. XML users accept entity encoding as the cost of
  // the strictest, most delimiter-safe format.
  return `<reference ${attrs}>\n${escapeXmlText(content)}\n</reference>`;
}

function markdownWrap(label: string, sectionId: string | null, content: string): string {
  const heading = sectionId ? `${label}#${sectionId}` : label;
  // Heading + content + thematic break, per the spec's Markdown shape.
  // Content is left raw — a stray `---` or `## ` only nests structure,
  // which markdown-aware surfaces render fine.
  return `## Reference: ${heading}\n\n${content}\n\n---`;
}

function plainWrap(label: string, sectionId: string | null, content: string): string {
  const head = sectionId ? `${label}#${sectionId}` : label;
  return `--- ${head} ---\n${content}\n--- end ---`;
}

function escapeXmlAttr(value: string): string {
  // Ampersand first so the entities introduced below aren't re-escaped.
  // Newline/tab/CR are character-referenced because XML attribute-value
  // normalisation otherwise collapses them to a space on parse, silently
  // losing structure in a multi-line section_id or path.
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/\n/g, "&#10;")
    .replace(/\r/g, "&#13;")
    .replace(/\t/g, "&#9;");
}

function escapeXmlText(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
