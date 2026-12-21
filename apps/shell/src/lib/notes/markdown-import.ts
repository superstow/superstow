import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import type { Frontmatter, FrontmatterValue } from "@/lib/api/types";
import {
  checkValue,
  IMPORT_RAW_KEY,
  keyError,
  VALUE_MAX_BYTES,
} from "@/lib/notes/frontmatter-yaml";
import {
  frontmatterLinks,
  type LinkIndex,
  type LinkNote,
  linkIndex,
  resolveInner,
  resolveLink,
} from "@/lib/notes/links";
import { bodyOverLimit, formatSize, metaOverLimit } from "@/lib/notes/note-limits";
import { firstFreePath, TakenPaths } from "@/lib/notes/paths";
import { checkMeta, MetaError, type NoteMeta, serialiseMeta } from "@/lib/notes/sealed-meta";
import { textLinks } from "@/lib/notes/text-links";
import { pathError } from "@/lib/notes/validate";

/**
 * Pure planning for bulk markdown import (the owner path: warnings, never
 * blocks). Parses a set of markdown files with YAML frontmatter into a plan of
 * notes to create, plus a warnings report. No network, no encryption, no id
 * minting: the apply step (markdown-import-apply) drives the create calls.
 * Frontmatter links are kept as written; they resolve by name when read (see
 * `links.ts`), so nothing here converts them.
 *
 * The plan holds only what the upload accepts. Every planned note passes the
 * same checks the upload runs (`checkMeta`) and fits the server's size limits,
 * so nothing the preview called fine fails at the end. A note that cannot fit
 * is left out of the plan with a warning saying why, before anything is sent.
 *
 * Two-tier frontmatter: a key and value the upload accepts as a field maps
 * straight onto the superstow frontmatter. Anything else (a nested value, a key
 * the key rule refuses, a list or value past its limits, a number like `.inf`)
 * is kept aside as written, as YAML under the reserved `_import_raw` key, and
 * re-expanded on export, so nothing is dropped.
 */

/** A file handed to the importer: a vault-relative path and its raw text. */
export type ImportFile = {
  readonly path: string;
  readonly text: string;
};

export { IMPORT_RAW_KEY };

export type ImportWarningKind =
  | "complex_value" // a nested/mixed value kept aside as raw
  | "kept_aside" // a key or value the upload refuses as a field, kept aside as raw
  | "unresolved_ref" // a frontmatter link with no matching note in the set
  | "invalid_path" // the file path can't map to a note path; not imported
  | "trimmed_path" // spaces trimmed from the path, perhaps renamed to stay free
  | "too_large" // the note is past the server's size limits; not imported
  | "refused" // the upload's own check refuses it; not imported
  | "parse_error"; // frontmatter isn't valid YAML

/** Warning kinds that leave a file out of the plan. */
export const SKIPPING_WARNINGS: ReadonlySet<ImportWarningKind> = new Set([
  "invalid_path",
  "too_large",
  "refused",
]);

export type ImportWarning = {
  readonly path: string;
  readonly kind: ImportWarningKind;
  readonly message: string;
};

/** A frontmatter entry kept aside under the raw key, and why. */
export type KeptAside = { readonly key: string; readonly reason: string };

export type PlannedNote = {
  /** superstow note path (folders preserved, trailing `.md` stripped). */
  readonly path: string;
  /** Frontmatter as written, links included. */
  readonly frontmatter: Frontmatter;
  readonly body: string;
  /** The entries kept aside under the raw key, in the order written. */
  readonly keptAside: ReadonlyArray<KeptAside>;
  /** The source file path, for the manifest and idempotent re-import. */
  readonly sourcePath: string;
};

export type ImportPlan = {
  readonly notes: ReadonlyArray<PlannedNote>;
  readonly warnings: ReadonlyArray<ImportWarning>;
  readonly stats: {
    readonly total: number;
    /** Links in frontmatter, and of those the ones that name a note. */
    readonly refsDetected: number;
    readonly refsResolvable: number;
    /** Links in the notes' text that name a note. One that names none is
     *  ordinary (a note not written yet), so it is not counted or warned of. */
    readonly textRefsResolvable: number;
    /** Notes carrying unmodeled frontmatter (a note with several nested
     *  values counts once). */
    readonly complexNotes: number;
    /** Files left out of the plan (see `SKIPPING_WARNINGS`), so the result
     *  can still say so once the preview is gone. */
    readonly notImported: number;
  };
};

/** True if the note carries frontmatter the wire shape can't hold, preserved
 *  under the reserved raw key. */
export function hasUnmodeledFrontmatter(note: PlannedNote): boolean {
  return note.frontmatter[IMPORT_RAW_KEY] !== undefined;
}

/** Split a markdown document into its YAML frontmatter block and body. */
export function splitFrontmatter(text: string): { frontmatter: string | null; body: string } {
  // A frontmatter block is `---` on the first line, then YAML, then a closing
  // `---` line. Tolerant of a leading BOM and CRLF line endings.
  const normalised = text.replace(/^﻿/, "");
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(normalised);
  if (!match) return { frontmatter: null, body: normalised };
  return { frontmatter: match[1] ?? "", body: match[2] ?? "" };
}

/** Map a parsed YAML value to a wire FrontmatterValue, or flag it as complex.
 *  A list of mixed scalars becomes a list of text. */
function mapValue(value: unknown): { value: FrontmatterValue } | { complex: true } {
  if (value === null || value === undefined) return { value: null };
  const t = typeof value;
  if (t === "string" || t === "boolean" || t === "number") {
    return { value: value as string | boolean | number };
  }
  if (value instanceof Date) return { value: value.toISOString() };
  if (Array.isArray(value)) {
    if (value.every((x) => typeof x === "string")) return { value: value as string[] };
    if (value.every((x) => ["string", "number", "boolean"].includes(typeof x))) {
      return { value: value.map(String) };
    }
  }
  return { complex: true };
}

/** Where one frontmatter entry goes: a field the upload accepts, or aside with
 *  the reason the upload would refuse it as a field. The checks are the
 *  upload's own. */
function place(
  key: string,
  value: unknown,
): { field: FrontmatterValue } | { aside: string; nested: boolean } {
  if (key === IMPORT_RAW_KEY) {
    return { aside: `"${key}" is a name the import keeps for itself.`, nested: false };
  }
  const badKey = keyError(key);
  if (badKey) return { aside: badKey, nested: false };
  const mapped = mapValue(value);
  if ("complex" in mapped) return { aside: `"${key}" holds a nested value.`, nested: true };
  const checked = checkValue(key, mapped.value);
  return "error" in checked ? { aside: checked.error, nested: false } : { field: checked.value };
}

/** The UTF-8 length of one code point. */
const utf8Length = (cp: number) => (cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4);

/** `text` in pieces of at most `maxBytes` UTF-8 bytes, never splitting a
 *  character. One piece when it fits. */
function splitUtf8(text: string, maxBytes: number): string[] {
  const pieces: string[] = [];
  let start = 0;
  let at = 0;
  let bytes = 0;
  for (const ch of text) {
    const n = utf8Length(ch.codePointAt(0) ?? 0);
    if (bytes + n > maxBytes) {
      pieces.push(text.slice(start, at));
      start = at;
      bytes = 0;
    }
    bytes += n;
    at += ch.length;
  }
  pieces.push(text.slice(start));
  return pieces;
}

/** The kept-aside entries as the raw key's value: YAML, which (unlike JSON)
 *  keeps `.inf` and `.nan`. Text past the value cap becomes a list of pieces,
 *  so a long value is kept too; the note's own size limit still applies. */
function rawValue(aside: Readonly<Record<string, unknown>>): FrontmatterValue {
  const pieces = splitUtf8(stringifyYaml(aside, { lineWidth: 0 }), VALUE_MAX_BYTES);
  return pieces.length === 1 ? (pieces[0] as string) : pieces;
}

/** Map a vault file path to a superstow note path: strip a trailing `.md`,
 *  trim each segment, then hold it to the upload's path rule. */
function locate(filePath: string): { path: string; trimmed: boolean } | { error: string } {
  const bare = filePath
    .replace(/^\/+/, "")
    .replace(/\/+$/, "")
    .replace(/\.(md|markdown)$/i, "");
  const path = bare
    .split("/")
    .map((segment) => segment.trim())
    .join("/");
  const issue = pathError(path);
  return issue ? { error: issue } : { path, trimmed: path !== bare };
}

type Warn = (kind: ImportWarningKind, message: string) => void;

/** The frontmatter block parsed as a mapping; empty when it is none. */
function parseFrontmatter(text: string | null, warn: Warn): Record<string, unknown> {
  if (text === null || text.trim().length === 0) return {};
  try {
    const result = parseYaml(text);
    if (result && typeof result === "object" && !Array.isArray(result)) {
      return result as Record<string, unknown>;
    }
  } catch {
    warn("parse_error", "Frontmatter isn't valid YAML; imported with an empty frontmatter.");
  }
  return {};
}

/** One file as a planned note at `path`, or `null` (with a warning) when the
 *  upload would refuse it whatever is kept aside. */
function planNote(file: ImportFile, path: string, warn: Warn): PlannedNote | null {
  const { frontmatter: fmText, body } = splitFrontmatter(file.text);
  const bodyOver = bodyOverLimit(body);
  if (bodyOver) {
    warn(
      "too_large",
      `Too large to import: ${formatSize(bodyOver.bytes)} of text, and a note holds at most ${formatSize(bodyOver.max)}.`,
    );
    return null;
  }

  // Null prototypes, so a key literally named `__proto__` stays a key.
  const fm: Record<string, FrontmatterValue> = Object.create(null);
  const aside: Record<string, unknown> = Object.create(null);
  const keptAside: KeptAside[] = [];

  for (const [key, value] of Object.entries(parseFrontmatter(fmText, warn))) {
    const placed = place(key, value);
    if ("aside" in placed) {
      aside[key] = value;
      keptAside.push({ key, reason: placed.aside });
      if (placed.nested) {
        warn("complex_value", `"${key}" has a nested value; preserved as raw and round-tripped.`);
      } else {
        warn("kept_aside", `${placed.aside} Kept aside as written, and given back on export.`);
      }
      continue;
    }
    fm[key] = placed.field;
  }
  if (keptAside.length > 0) fm[IMPORT_RAW_KEY] = rawValue(aside);

  const frontmatter: Frontmatter = { ...fm };
  const meta: NoteMeta = { path, frontmatter, structure: null, imported: true };
  const metaOver = metaOverLimit(serialiseMeta(meta));
  if (metaOver) {
    warn(
      "too_large",
      `Too large to import: its frontmatter is ${formatSize(metaOver.bytes)}, and a note holds at most ${formatSize(metaOver.max)} of it.`,
    );
    return null;
  }
  // The upload's own check, so the plan cannot drift from it. Everything above
  // is shaped to pass it; this is the guard if that ever stops being true.
  try {
    checkMeta(meta);
  } catch (err) {
    if (!(err instanceof MetaError)) throw err;
    warn("refused", `The upload would refuse it: ${err.message}`);
    return null;
  }
  return { path, frontmatter, body, keptAside, sourcePath: file.path };
}

/** How many links in `body`, written in a note at `fromPath`, name a note. A
 *  link to a heading in the same note names none. */
export function resolvedTextLinks(body: string, fromPath: string, index: LinkIndex): number {
  let n = 0;
  for (const { inner } of textLinks(body)) {
    if (resolveInner(inner, fromPath, index)?.kind === "note") n++;
  }
  return n;
}

/**
 * Build the import plan from a set of files. Pure. Links are resolved against
 * the notes the plan makes and `vault`, the notes already there.
 */
export function buildImportPlan(
  files: ReadonlyArray<ImportFile>,
  vault: ReadonlyArray<LinkNote> = [],
): ImportPlan {
  const warnings: ImportWarning[] = [];
  const notes: PlannedNote[] = [];
  const warnFor =
    (path: string): Warn =>
    (kind, message) =>
      warnings.push({ path, kind, message });

  // A trimmed path that lands on another note's takes the next free name, the
  // way the app names a new note or a copy. Paths as written keep theirs here;
  // two that differ only in case, or one a note in the vault has, take the next
  // free name when the run makes them (`applyImport`).
  const located = files.map((file) => ({ file, at: locate(file.path) }));
  const taken = new TakenPaths();
  for (const { at } of located) if ("path" in at && !at.trimmed) taken.add(at.path);

  for (const { file, at } of located) {
    const warn = warnFor(file.path);
    if ("error" in at) {
      warn("invalid_path", `Can't map "${file.path}" to a note path (${at.error}); skipped.`);
      continue;
    }
    let path = at.path;
    if (at.trimmed) {
      path = firstFreePath(at.path, taken);
      taken.add(path);
      warn(
        "trimmed_path",
        path === at.path
          ? `Spaces trimmed from the name: imported as "${path}".`
          : `Spaces trimmed from the name, and "${at.path}" is taken: imported as "${path}".`,
      );
    }
    const note = planNote(file, path, warn);
    if (note) notes.push(note);
  }

  // Links that resolve among the notes the plan will create, so a link to a
  // skipped one is unresolved, or among the notes already in the vault. The
  // result counts again, against the vault as the run leaves it.
  const index = linkIndex([
    ...vault.filter((n) => n.deleted_at === null),
    ...notes.map((n) => ({ note_id: n.sourcePath, path: n.path, deleted_at: null })),
  ]);
  let refsDetected = 0;
  let refsResolvable = 0;
  let textRefsResolvable = 0;
  for (const note of notes) {
    textRefsResolvable += resolvedTextLinks(note.body, note.path, index);
    for (const { key, link } of frontmatterLinks(note.frontmatter)) {
      refsDetected++;
      if (resolveLink(link.target, note.path, index)) {
        refsResolvable++;
        continue;
      }
      warnings.push({
        path: note.sourcePath,
        kind: "unresolved_ref",
        message: `${key} -> "${link.target}" matches no note here or in the import; kept as written.`,
      });
    }
  }

  return {
    notes,
    warnings,
    stats: {
      total: notes.length,
      refsDetected,
      refsResolvable,
      textRefsResolvable,
      complexNotes: notes.filter(hasUnmodeledFrontmatter).length,
      notImported: warnings.filter((w) => SKIPPING_WARNINGS.has(w.kind)).length,
    },
  };
}
