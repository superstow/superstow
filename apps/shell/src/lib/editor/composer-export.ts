import type { Mark, Node } from "prosemirror-model";
import type { ComposerReference } from "./composer-serialise";

export type ExportOptions = {
  /**
   * Override the name emitted for a ref node, given its target note id.
   * Used to feed the live resolution cache through so renames propagate
   * into the clipboard output — same source of truth the chip uses to
   * render its visible label. Returning null falls back to the chip's
   * stored `display_label` (the value at insertion time).
   *
   * Staleness contract: the resolver is trusted as live. If the cache
   * holds an out-of-date name (e.g. between a remote rename and the
   * WS `note.updated` invalidation landing) the prompt will reflect
   * that stale name. The window is bounded by the realtime stream
   * the chip display already depends on.
   */
  resolveName?: (targetNoteId: string) => string | null;
};

/** Raw attrs of a `ref` node, handed to a `RefRenderer`. */
export type RefInfo = {
  readonly targetId: string;
  readonly sectionId: string | null;
  /** The `display_label` baked into the doc at insertion time. */
  readonly storedLabel: string;
};

/**
 * Decides what text a `ref` node contributes to the rendered output.
 * The plain breadcrumb form (`@name#section`) and each wrapper format
 * supply their own renderer; the block/inline walker is shared.
 */
export type RefRenderer = (ref: RefInfo) => string;

/**
 * The canonical `@name#section` breadcrumb string for a ref. This is
 * the @-trigger's input syntax, the chip's visible label, the
 * reference-only export form, and the fallback every wrapper format
 * degrades to when content is unresolved — all the same string by
 * design, so it lives in one place. Section anchor is omitted when null.
 */
export function refBreadcrumb(name: string, sectionId: string | null): string {
  return sectionId ? `@${name}#${sectionId}` : `@${name}`;
}

/**
 * Walks the doc's top-level blocks and renders each to a string,
 * delegating `ref` nodes to `renderRef`. Shared by `docToPrompt` (the
 * reference-only breadcrumb form) and `assemblePrompt` (the wrapper
 * formats) so prose/heading/code-block rendering can't drift between
 * them. Returns one string per block (callers join + trim).
 */
export function renderDocBlocks(doc: Node, renderRef: RefRenderer): string[] {
  const blocks: string[] = [];
  doc.forEach((block) => {
    if (block.type.name === "heading") {
      const level = block.attrs.level as number;
      const inner = renderInline(block, renderRef);
      // Empty headings collapse to nothing; emitting `## ` alone would
      // confuse a chat surface into rendering an empty section header.
      blocks.push(inner.length === 0 ? "" : `${"#".repeat(level)} ${inner}`);
      return;
    }
    if (block.type.name === "code_block") {
      blocks.push(fencedCodeBlock(block.textContent));
      return;
    }
    if (block.type.name === "bullet_list" || block.type.name === "ordered_list") {
      blocks.push(renderList(block, renderRef, 0).join("\n"));
      return;
    }
    if (block.type.name === "paragraph") {
      blocks.push(renderInline(block, renderRef));
      return;
    }
  });
  return blocks;
}

/**
 * Renders a list node to markdown-style lines (`- ` for bullets, `N. `
 * for ordered, two spaces per nesting level). Lists serialise the same
 * across every wrapper format — like headings, the doc's own structure
 * is markdown-shaped; only injected ref *content* is format-wrapped.
 * Recurses for nested sub-lists; a continuation paragraph in an item is
 * indented under the marker. Ordered numbering starts from the list's
 * `order` attr.
 */
function renderList(list: Node, renderRef: RefRenderer, depth: number): string[] {
  const ordered = list.type.name === "ordered_list";
  const start = ordered ? (list.attrs.order as number) : 1;
  const indent = "  ".repeat(depth);
  const lines: string[] = [];
  let i = 0;
  list.forEach((item) => {
    const marker = ordered ? `${start + i}. ` : "- ";
    let seenMarkerLine = false;
    item.forEach((child) => {
      if (child.type.name === "bullet_list" || child.type.name === "ordered_list") {
        lines.push(...renderList(child, renderRef, depth + 1));
        return;
      }
      if (child.type.name === "paragraph") {
        const text = renderInline(child, renderRef);
        if (!seenMarkerLine) {
          lines.push(`${indent}${marker}${text}`);
          seenMarkerLine = true;
        } else {
          // Continuation paragraph: indent one level past the marker.
          lines.push(`${indent}  ${text}`);
        }
      }
    });
    // An item whose leading paragraph is empty still gets a marker line.
    if (!seenMarkerLine) lines.push(`${indent}${marker}`);
    i++;
  });
  return lines;
}

/** Drops trailing empty blocks so a near-empty doc emits "" not blank lines. */
export function trimTrailingEmpty(blocks: ReadonlyArray<string>): string[] {
  const out = [...blocks];
  while (out.length > 0 && out[out.length - 1] === "") out.pop();
  return out;
}

/**
 * Serialise a composer doc into the reference-only breadcrumb form:
 * paragraphs separated by a blank line, refs rendered as `@name`
 * (matching what the user sees on the chip), marks emitted with their
 * markdown delimiters. No ref content is inlined — this is the form
 * the footer copy used pre-wrapper-formats and the basis for the
 * "copy without content" variant.
 *
 * Returns "" for an empty doc (single empty paragraph) so callers can
 * gate clipboard writes on length.
 */
export function docToPrompt(doc: Node, opts: ExportOptions = {}): string {
  const renderRef: RefRenderer = (ref) => {
    const name = resolveRefName(ref.targetId, ref.storedLabel, opts);
    // Anchor syntax matches the @-trigger's input form so the export
    // round-trips through copy → paste → re-author.
    return refBreadcrumb(name, ref.sectionId);
  };
  return trimTrailingEmpty(renderDocBlocks(doc, renderRef)).join("\n\n");
}

/**
 * The composer's reference-only (breadcrumb, no content) form: the
 * instructions prose followed by a `@name#section` breadcrumb for each
 * managed reference. The structured counterpart to `docToPrompt` — the
 * basis for "copy without content". Description is editor-only and is
 * never emitted.
 */
export function docToComposerReferenceOnly(
  instructions: Node,
  references: ReadonlyArray<ComposerReference>,
  opts: ExportOptions = {},
): string {
  const head = docToPrompt(instructions, opts);
  const refLines = references.map((r) =>
    refBreadcrumb(resolveRefName(r.target_note_id, r.display_label, opts), r.section_id),
  );
  return [head, ...refLines].filter((s) => s.length > 0).join("\n\n");
}

/**
 * Fence width adapts to the longest backtick run inside the content
 * per CommonMark — a sample that itself contains ``` (markdown about
 * markdown, AI prompts about code) doesn't close the outer fence early.
 */
export function fencedCodeBlock(text: string): string {
  const runs = text.match(/`+/g) ?? [];
  const longest = runs.reduce((max, run) => Math.max(max, run.length), 0);
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}\n${text}\n${fence}`;
}

function renderInline(block: Node, renderRef: RefRenderer): string {
  let out = "";
  block.forEach((child) => {
    if (child.type.name === "ref") {
      out += renderRef({
        targetId: child.attrs.target_note_id as string,
        sectionId: child.attrs.section_id as string | null,
        storedLabel: child.attrs.display_label as string,
      });
      return;
    }
    if (child.isText && child.text) {
      out += applyMarks(child.text, child.marks);
    }
  });
  return out;
}

/**
 * Resolves a ref's display name via the caller's live resolver,
 * falling back to the stored label. Exported so wrapper-format
 * renderers share the same empty-id guard and throw-safety the
 * breadcrumb form uses.
 */
export function resolveRefName(targetId: string, stored: string, opts: ExportOptions): string {
  // An empty target id means the chip is malformed; never ask the cache
  // for it (a cached `""` entry would silently win and emit the wrong
  // name).
  if (!targetId || !opts.resolveName) return stored;
  try {
    return opts.resolveName(targetId) ?? stored;
  } catch {
    // Clipboard path: a misbehaving resolver must not break copy. Fall
    // through to the authored label, which is always present.
    return stored;
  }
}

// Mark delimiters keyed by mark name. The order in which we wrap is
// deterministic — strongest emphasis on the outside — so combined
// marks render predictably (e.g. bold + italic → `***text***`).
const MARK_DELIMS: ReadonlyArray<readonly [string, string]> = [
  ["code", "`"],
  ["em", "*"],
  ["strong", "**"],
];

function applyMarks(text: string, marks: ReadonlyArray<Mark>): string {
  if (marks.length === 0) return text;
  // `code` is exclusive in markdown: a code span inside `**...**` would
  // render as literal asterisks around the span, not bold code. When the
  // user has applied code together with strong/em (the composer schema
  // allows it), emit just backticks — the visual intent is monospace.
  if (marks.some((m) => m.type.name === "code")) return `\`${text}\``;
  let out = text;
  for (const [name, delim] of MARK_DELIMS) {
    if (name === "code") continue;
    if (marks.some((m) => m.type.name === name)) {
      out = `${delim}${out}${delim}`;
    }
  }
  return out;
}
