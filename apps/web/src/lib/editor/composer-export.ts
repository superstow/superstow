import type { Mark, Node } from "prosemirror-model";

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

/**
 * Serialise a composer doc into the plain-text-ish form that lands in
 * the clipboard. The composer's terminus is the user's chat client, so
 * the output trades structure for predictability: paragraphs separated
 * by a blank line, refs rendered as `@name` (matching what the user
 * sees on the chip), and the three composer marks (strong / em / code)
 * emitted with their markdown delimiters since most LLM chat surfaces
 * interpret markdown sensibly.
 *
 * Returns "" for an empty doc (single empty paragraph) so callers can
 * gate clipboard writes on length.
 */
export function docToPrompt(doc: Node, opts: ExportOptions = {}): string {
  const blocks: string[] = [];

  doc.forEach((block) => {
    if (block.type.name === "heading") {
      const level = block.attrs.level as number;
      const inner = renderInline(block, opts);
      // Empty headings collapse to nothing; emitting `## ` alone would
      // confuse a chat surface into rendering an empty section header.
      if (inner.length === 0) {
        blocks.push("");
        return;
      }
      blocks.push(`${"#".repeat(level)} ${inner}`);
      return;
    }
    if (block.type.name === "code_block") {
      // Fenced block. Per CommonMark, the opening fence must be at
      // least one backtick longer than the longest backtick run inside
      // the block — otherwise a sample that itself contains ``` (e.g.
      // markdown about markdown, AI prompts about code) closes the
      // outer fence early and corrupts the rest of the clipboard.
      blocks.push(fencedCodeBlock(block.textContent));
      return;
    }
    if (block.type.name === "paragraph") {
      blocks.push(renderInline(block, opts));
      return;
    }
  });

  // Drop trailing empty blocks so a fresh-ish composer (one empty
  // line) emits "" rather than a stray blank line.
  while (blocks.length > 0 && blocks[blocks.length - 1] === "") {
    blocks.pop();
  }

  return blocks.join("\n\n");
}

function fencedCodeBlock(text: string): string {
  // Find the longest run of consecutive backticks anywhere in the
  // content; fence with one more than that, with a floor of three.
  const runs = text.match(/`+/g) ?? [];
  const longest = runs.reduce((max, run) => Math.max(max, run.length), 0);
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}\n${text}\n${fence}`;
}

function renderInline(block: Node, opts: ExportOptions): string {
  let out = "";
  block.forEach((child) => {
    if (child.type.name === "ref") {
      const stored = child.attrs.display_label as string;
      const targetId = child.attrs.target_note_id as string;
      const sectionId = child.attrs.section_id as string | null;
      const name = resolveRefName(targetId, stored, opts);
      // Anchor syntax matches the @-trigger's input form (`@name#section`)
      // so the export round-trips through copy → paste → re-author.
      out += sectionId ? `@${name}#${sectionId}` : `@${name}`;
      return;
    }
    if (child.isText && child.text) {
      out += applyMarks(child.text, child.marks);
    }
  });
  return out;
}

function resolveRefName(targetId: string, stored: string, opts: ExportOptions): string {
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
