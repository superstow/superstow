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
 * Build a `NoteStructure` from markdown, reusing ids from `previous`.
 *
 * Section matching is two-pass:
 *   1. Heading-text match (case-insensitive, whitespace-normalised) —
 *      defends against insertion-before, deletion, and reorder.
 *   2. Position-only fallback for what's left — defends against
 *      heading rename, which clears the heading-text match.
 *
 * Paragraph matching: content hash within the matched section.
 */
export function mergeStructure(previous: NoteStructure | null, markdown: string): NoteStructure {
  const parsed = parseRawSections(markdown);
  const prevSections = previous?.sections ?? [];

  const prevByHeading = new Map<string, SectionStructure>();
  for (const s of prevSections) {
    const key = hashContent(s.heading);
    if (!prevByHeading.has(key)) prevByHeading.set(key, s);
  }
  const consumed = new Set<string>();

  // Pass 1: heading-text resolution. For sections that don't match by
  // text, record `null` so pass 2 can fill them positionally.
  const matched: Array<SectionStructure | null> = parsed.map((sec) => {
    const key = hashContent(sec.heading);
    const prev = prevByHeading.get(key);
    if (prev && !consumed.has(prev.id)) {
      consumed.add(prev.id);
      return prev;
    }
    return null;
  });

  // Pass 2: positional fallback over unconsumed prev sections, in order.
  const unconsumed = prevSections.filter((s) => !consumed.has(s.id));
  let unconsumedCursor = 0;
  for (let i = 0; i < matched.length; i++) {
    if (matched[i] !== null) continue;
    const prev = unconsumed[unconsumedCursor++];
    if (prev) matched[i] = prev;
  }

  const sections = parsed.map((sec, i): SectionStructure => {
    const prev = matched[i];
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

/**
 * Returns the raw markdown for the section in `structure` whose `id`
 * matches `sectionId`. Preserves the original heading prefix and line
 * formatting (no re-serialisation), which matters because the wrapper-
 * format renderer treats the returned text as opaque markdown.
 *
 * Returns null if the structure is absent or the id isn't present.
 * Indexing follows `parseRawSections`: a leading preamble with no
 * heading and no content is skipped, so the i-th section in
 * `structure.sections` is the i-th section by `parseRawSections`.
 */
export function extractSectionMarkdown(
  body: string,
  sectionId: string,
  structure: NoteStructure | null,
): string | null {
  if (!structure) return null;
  const idx = structure.sections.findIndex((s) => s.id === sectionId);
  if (idx < 0) return null;
  const lines = body.split("\n");
  const ranges = sectionLineRangesFromLines(lines);
  const range = ranges[idx];
  if (!range) return null;
  // Drift guard: if the structure was built from a different body than
  // the one we just decrypted, index alignment can land on the wrong
  // span. Cross-check the heading text at the computed range against
  // what `structure` claims it should be; on mismatch, return null so
  // the caller surfaces `section_missing` rather than silently emitting
  // the wrong section's content.
  const expectedHeading = structure.sections[idx]?.heading ?? "";
  if (!headingAtRangeMatches(lines[range.start] ?? "", expectedHeading)) {
    return null;
  }
  return lines.slice(range.start, range.end).join("\n").replace(/\n+$/, "");
}

/**
 * True iff the body line at the range's start position is consistent
 * with `structure`'s claimed heading text. For a preamble section
 * (`heading === ""`) the line must NOT match the heading pattern. For
 * a headed section the line must match AND the captured heading text
 * must align (case-insensitive, whitespace-normalised — same hash
 * function `mergeStructure` uses for its heading-text match).
 */
function headingAtRangeMatches(line: string, expectedHeading: string): boolean {
  const match = line.match(HEADING_PATTERN);
  if (expectedHeading === "") return match === null;
  if (!match) return false;
  return hashContent(match[2] ?? "") === hashContent(expectedHeading);
}

type LineRange = { readonly start: number; readonly end: number };

function sectionLineRangesFromLines(lines: ReadonlyArray<string>): ReadonlyArray<LineRange> {
  type Span = { start: number; end: number; hasContent: boolean };
  const spans: Span[] = [];
  let cursor: Span = { start: 0, end: 0, hasContent: false };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (HEADING_PATTERN.test(line)) {
      cursor.end = i;
      spans.push(cursor);
      // The heading line itself counts as content for its own span.
      cursor = { start: i, end: i, hasContent: true };
    } else if (line.trim().length > 0) {
      cursor.hasContent = true;
    }
  }
  cursor.end = lines.length;
  spans.push(cursor);

  // Drop a leading empty preamble (no heading, no content) — matches
  // parseRawSections's preamble-drop so index alignment with
  // `structure.sections` holds.
  if (spans[0] && !spans[0].hasContent) {
    spans.shift();
  }
  return spans.map(({ start, end }) => ({ start, end }));
}
