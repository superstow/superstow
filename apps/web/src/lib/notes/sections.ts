/**
 * Section + paragraph identity for the op-log substrate.
 *
 * Notes are markdown. Sections are runs delimited by H1/H2 headings;
 * paragraphs are blank-line-separated runs inside a section. Each
 * carries a stable id so renames/reorders don't lose track of them:
 * an edit to a heading keeps the section_id; reordering paragraphs
 * keeps each paragraph_id.
 *
 * Matching strategy (v1):
 *   - Sections match by *position within the document*: i-th heading
 *     in the new doc inherits the i-th id from the old. Heading rename
 *     is the canonical case this defends against.
 *   - Paragraphs match by *content hash within their section*. Edits
 *     mint a new id (acceptable — we can't tell "edited" from "new"
 *     without a diff algorithm); reorder + reuse preserve the id.
 *   - New sections / paragraphs get fresh ids via `crypto.randomUUID()`.
 *
 * Trade-offs documented in code; richer matching (Myers diff, semantic
 * similarity) is a post-v1 polish.
 */

export type ParagraphStructure = {
  readonly id: string;
  /** Lower-cased, whitespace-normalised content; used as the match key. */
  readonly content_hash: string;
};

export type SectionStructure = {
  readonly id: string;
  readonly heading: string;
  readonly paragraphs: ReadonlyArray<ParagraphStructure>;
};

export type NoteStructure = {
  readonly sections: ReadonlyArray<SectionStructure>;
};

const HEADING_PATTERN = /^(#{1,2})\s+(.*?)\s*$/;
const WHITESPACE_NORMALISE = /\s+/g;

type ParsedSection = {
  heading: string;
  paragraphContents: string[];
};

function parseRawSections(markdown: string): ParsedSection[] {
  const lines = markdown.split("\n");
  const sections: ParsedSection[] = [];
  let current: ParsedSection = { heading: "", paragraphContents: [] };
  let buffer: string[] = [];

  function flushBuffer() {
    if (buffer.length === 0) return;
    const text = buffer.join("\n").trim();
    if (text.length > 0) current.paragraphContents.push(text);
    buffer = [];
  }

  for (const line of lines) {
    const heading = line.match(HEADING_PATTERN);
    if (heading) {
      flushBuffer();
      sections.push(current);
      current = { heading: heading[2] ?? "", paragraphContents: [] };
      continue;
    }
    if (line.trim().length === 0) {
      flushBuffer();
    } else {
      buffer.push(line);
    }
  }
  flushBuffer();
  sections.push(current);

  // Drop a leading empty preamble section if there's no heading and no
  // paragraphs — we only keep it when the document opens with body.
  if (
    sections.length > 0 &&
    sections[0]!.heading === "" &&
    sections[0]!.paragraphContents.length === 0
  ) {
    sections.shift();
  }
  return sections;
}

function hashContent(text: string): string {
  return text.toLowerCase().replace(WHITESPACE_NORMALISE, " ").trim();
}

function freshId(): string {
  // crypto.randomUUID is available in modern browsers and Node 19+.
  return crypto.randomUUID();
}

/**
 * Build a `NoteStructure` from markdown, reusing ids from `previous`
 * where matches are found. Position-based for sections; content-hash
 * within section for paragraphs.
 */
export function mergeStructure(previous: NoteStructure | null, markdown: string): NoteStructure {
  const parsed = parseRawSections(markdown);
  const prevSections = previous?.sections ?? [];

  const sections = parsed.map((sec, i): SectionStructure => {
    const prev = prevSections[i];
    const sectionId = prev?.id ?? freshId();

    const prevByHash = new Map<string, string>();
    if (prev) {
      for (const p of prev.paragraphs) prevByHash.set(p.content_hash, p.id);
    }

    const paragraphs: ParagraphStructure[] = sec.paragraphContents.map((content) => {
      const content_hash = hashContent(content);
      const id = prevByHash.get(content_hash) ?? freshId();
      // Once consumed, drop so two identical paragraphs don't collide.
      prevByHash.delete(content_hash);
      return { id, content_hash };
    });

    return { id: sectionId, heading: sec.heading, paragraphs };
  });

  return { sections };
}

/** Count of sections in the structure — drives the `§N` visual. */
export function sectionCount(structure: NoteStructure | null): number {
  return structure?.sections.length ?? 0;
}
