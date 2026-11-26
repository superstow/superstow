import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import type { Frontmatter, FrontmatterValue } from "@/lib/api/types";
import { checkValue, keyError, VALUE_MAX_BYTES } from "@/lib/notes/frontmatter-yaml";
import { bodyOverLimit, formatSize, metaOverLimit } from "@/lib/notes/note-limits";
import { firstFreePath } from "@/lib/notes/paths";
import { checkMeta, MetaError, type NoteMeta, serialiseMeta } from "@/lib/notes/sealed-meta";
import { validatePath } from "@/lib/notes/validate";

/**
 * Pure planning for bulk markdown import (the owner path: warnings, never
 * blocks). Parses a set of markdown files with YAML frontmatter into a plan of
 * notes to create, plus a warnings report. No network, no encryption, no id
 * minting: the apply step (markdown-import-apply) drives the create calls and
 * resolves frontmatter wikilinks to ids.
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

/** Reserved key holding the frontmatter entries the upload can't store as
 *  fields, as YAML text, so export can give them back. Text past the value cap
 *  is split into a list of pieces, in order. Notes imported before this held
 *  JSON here, which export still reads. */
export const IMPORT_RAW_KEY = "_import_raw";

/** The built-in ref fields whose double-bracket wikilink values resolve to note ids. */
const REF_FIELDS: ReadonlySet<string> = new Set(["project", "parent", "supersedes", "related"]);

export type ImportWarningKind =
  | "complex_value" // a nested/mixed value kept aside as raw
  | "kept_aside" // a key or value the upload refuses as a field, kept aside as raw
  | "unresolved_ref" // a frontmatter wikilink with no matching note in the set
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

/** A pending frontmatter ref to resolve at apply time (wikilink target -> id). */
export type PendingRef = {
  readonly field: string;
  /** Wikilink target names, in order; resolved to ids against created notes. */
  readonly targets: ReadonlyArray<string>;
  /** The wikilink strings as written (with aliases if any), in the same order
   *  as `targets`. Kept verbatim for targets that never resolve. */
  readonly rawTargets: ReadonlyArray<string>;
  /** True if the field is multi-valued (a ref list like `related`). */
  readonly multi: boolean;
};

/** A frontmatter entry kept aside under the raw key, and why. */
export type KeptAside = { readonly key: string; readonly reason: string };

export type PlannedNote = {
  /** superstow note path (folders preserved, trailing `.md` stripped). */
  readonly path: string;
  /** Frontmatter as written. Ref fields hold their wikilinks as written; the
   *  apply step rewrites resolved ones to ids and leaves unresolved ones alone. */
  readonly frontmatter: Frontmatter;
  readonly body: string;
  /** Frontmatter wikilink refs to resolve once ids exist. */
  readonly pendingRefs: ReadonlyArray<PendingRef>;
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
    readonly refsDetected: number;
    readonly refsResolvable: number;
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

/** A double-bracket wikilink string (target, optional |alias) → its target. */
function wikilinkTarget(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const m = /^\[\[([^\]|]+)(?:\|[^\]]*)?\]\]$/.exec(value.trim());
  // An empty target (brackets around only spaces) is no link at all.
  const target = m?.[1]?.trim();
  return target ? target : null;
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

type RefValue = NonNullable<ReturnType<typeof wikilinkTargets>>;

/** Where one frontmatter entry goes: a field the upload accepts (with its
 *  wikilink ref, if it is one), or aside with the reason the upload would
 *  refuse it as a field. The checks are the upload's own. */
function place(
  key: string,
  value: unknown,
): { field: FrontmatterValue; ref: RefValue | null } | { aside: string; nested: boolean } {
  if (key === IMPORT_RAW_KEY) {
    return { aside: `"${key}" is a name the import keeps for itself.`, nested: false };
  }
  const badKey = keyError(key);
  if (badKey) return { aside: badKey, nested: false };
  if (REF_FIELDS.has(key)) {
    const ref = wikilinkTargets(value);
    if (ref) {
      const checked = checkValue(key, ref.raw);
      return "error" in checked ? { aside: checked.error, nested: false } : { field: ref.raw, ref };
    }
  }
  const mapped = mapValue(value);
  if ("complex" in mapped) return { aside: `"${key}" holds a nested value.`, nested: true };
  const checked = checkValue(key, mapped.value);
  return "error" in checked
    ? { aside: checked.error, nested: false }
    : { field: checked.value, ref: null };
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
  const issue = validatePath(path)[0];
  return issue ? { error: issue.reason } : { path, trimmed: path !== bare };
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
  const pendingRefs: PendingRef[] = [];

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
    // A ref field whose value is a wikilink (or list of them) stays in the
    // frontmatter as written; the apply step rewrites resolved ones to ids.
    if (placed.ref) {
      pendingRefs.push({
        field: key,
        targets: placed.ref.targets,
        rawTargets: placed.ref.rawTargets,
        multi: Array.isArray(value),
      });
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
  return { path, frontmatter, body, pendingRefs, keptAside, sourcePath: file.path };
}

/** Build the import plan from a set of files. Pure; resolves nothing yet. */
export function buildImportPlan(files: ReadonlyArray<ImportFile>): ImportPlan {
  const warnings: ImportWarning[] = [];
  const notes: PlannedNote[] = [];
  const warnFor =
    (path: string): Warn =>
    (kind, message) =>
      warnings.push({ path, kind, message });

  // A trimmed path that lands on another note's takes the next free name, the
  // way the app names a new note or a copy. Paths as written keep theirs.
  const located = files.map((file) => ({ file, at: locate(file.path) }));
  const taken = new Set<string>();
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

  // Known target names (path tail, case-insensitive) for ref resolvability:
  // only notes the plan will create, so a link to a skipped one is unresolved.
  const knownNames = new Set(notes.map((n) => displayName(n.path).toLowerCase()));
  let refsDetected = 0;
  let refsResolvable = 0;
  for (const note of notes) {
    for (const ref of note.pendingRefs) {
      for (const target of ref.targets) {
        refsDetected++;
        if (knownNames.has(target.toLowerCase())) {
          refsResolvable++;
          continue;
        }
        warnings.push({
          path: note.sourcePath,
          kind: "unresolved_ref",
          message: `${ref.field} -> "${target}" matches no imported note; kept as written.`,
        });
      }
    }
  }

  return {
    notes,
    warnings,
    stats: {
      total: notes.length,
      refsDetected,
      refsResolvable,
      complexNotes: notes.filter(hasUnmodeledFrontmatter).length,
      notImported: warnings.filter((w) => SKIPPING_WARNINGS.has(w.kind)).length,
    },
  };
}

/** Wikilink targets for a ref value: a single wikilink or a list of them.
 *  Returns the target names, the wikilinks as written (with aliases if any,
 *  in the same order), and the raw value for the frontmatter. */
function wikilinkTargets(
  value: unknown,
): { targets: string[]; rawTargets: string[]; raw: FrontmatterValue } | null {
  const one = wikilinkTarget(value);
  if (one !== null) {
    return { targets: [one], rawTargets: [value as string], raw: value as string };
  }
  if (Array.isArray(value)) {
    const targets: string[] = [];
    const rawTargets: string[] = [];
    for (const item of value) {
      const target = wikilinkTarget(item);
      if (target === null) return null;
      targets.push(target);
      rawTargets.push(item);
    }
    if (targets.length === 0) return null;
    return { targets, rawTargets, raw: rawTargets };
  }
  return null;
}

/** The display name of a note path (its trailing segment). */
export function displayName(path: string): string {
  const tail = path
    .split("/")
    .filter((s) => s.length > 0)
    .pop();
  return tail ?? path;
}
