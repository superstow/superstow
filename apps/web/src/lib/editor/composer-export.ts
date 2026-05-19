import type { Mark, Node } from "prosemirror-model";

/**
 * Serialise a composer doc into the plain-text-ish form that lands in
 * the clipboard. The composer's terminus is the user's chat client, so
 * the output trades structure for predictability: paragraphs separated
 * by a blank line, refs rendered as `@display_label` (matching what the
 * user sees on the chip), and the three composer marks (strong / em /
 * code) emitted with their markdown delimiters since most LLM chat
 * surfaces interpret markdown sensibly.
 *
 * Returns "" for an empty doc (single empty paragraph) so callers can
 * gate clipboard writes on length.
 */
export function docToPrompt(doc: Node): string {
  const paragraphs: string[] = [];

  doc.forEach((block) => {
    if (block.type.name !== "paragraph") return;
    paragraphs.push(renderParagraph(block));
  });

  // Drop trailing empty paragraphs so a fresh-ish composer (one empty
  // line) emits "" rather than a stray blank line.
  while (paragraphs.length > 0 && paragraphs[paragraphs.length - 1] === "") {
    paragraphs.pop();
  }

  return paragraphs.join("\n\n");
}

function renderParagraph(paragraph: Node): string {
  let out = "";
  paragraph.forEach((child) => {
    if (child.type.name === "ref") {
      const label = child.attrs.display_label as string;
      out += `@${label}`;
      return;
    }
    if (child.isText && child.text) {
      out += applyMarks(child.text, child.marks);
    }
  });
  return out;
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
