import { parse as parseYaml } from "yaml";
import type { Frontmatter, FrontmatterValue } from "@/lib/api/types";

/**
 * Pure planning for bulk markdown import (the owner path: warnings, never
 * blocks; nothing is rejected). Parses a set of markdown files with YAML
 * frontmatter into a plan of notes to create, plus a warnings report. No
 * network, no encryption, no id minting — the apply step (markdown-import-apply)
 * drives the create calls and resolves frontmatter wikilinks to ids.
 *
 * Two-tier frontmatter: scalar and string-list values map straight onto the
 * mondview frontmatter (modeled fields get schema treatment downstream, the
 * rest are preserved as-is). Values the wire shape can't hold (nested objects,
 * mixed-type lists) are preserved verbatim as JSON under the reserved
 * `_import_raw` key and re-expanded on export, so nothing is dropped.
 */

/** A file handed to the importer: a vault-relative path and its raw text. */
export type ImportFile = {
  readonly path: string;
  readonly text: string;
};

/** The literal type assigned to a note that declares none. Never inferred. */
export const IMPORTED_TYPE = "imported";

/** Reserved key holding frontmatter values the wire shape can't carry (nested
 *  objects, mixed lists), JSON-encoded, so export can reconstruct them. */
export const IMPORT_RAW_KEY = "_import_raw";

/** The built-in ref fields whose double-bracket wikilink values resolve to note ids. */
const REF_FIELDS: ReadonlySet<string> = new Set(["project", "parent", "supersedes", "related"]);

export type ImportWarningKind =
  | "untyped" // no `type:` → imported under IMPORTED_TYPE
  | "complex_value" // a nested/mixed value preserved as raw JSON
  | "unresolved_ref" // a frontmatter wikilink with no matching note in the set
  | "invalid_path" // the file path can't map to a note path
  | "parse_error"; // frontmatter isn't valid YAML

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
  /** True if the field is multi-valued (a ref list like `related`). */
  readonly multi: boolean;
};

export type PlannedNote = {
  /** mondview note path (folders preserved, trailing `.md` stripped). */
  readonly path: string;
  readonly type: string;
  /** Frontmatter with `type` set; ref fields with wikilinks are deferred. */
  readonly frontmatter: Frontmatter;
  readonly body: string;
  /** Frontmatter wikilink refs to resolve once ids exist. */
  readonly pendingRefs: ReadonlyArray<PendingRef>;
  /** The source file path, for the manifest and idempotent re-import. */
  readonly sourcePath: string;
};

export type ImportPlan = {
  readonly notes: ReadonlyArray<PlannedNote>;
  readonly warnings: ReadonlyArray<ImportWarning>;
  readonly stats: {
    readonly total: number;
    readonly untyped: number;
    readonly refsDetected: number;
    readonly refsResolvable: number;
    readonly complexValues: number;
  };
};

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
  return m?.[1]?.trim() ?? null;
}

/** Map a parsed YAML value to a wire FrontmatterValue, or flag it as complex. */
function mapValue(value: unknown): { value: FrontmatterValue } | { complex: unknown } {
  if (value === null || value === undefined) return { value: null };
  const t = typeof value;
  if (t === "string" || t === "boolean") return { value: value as string | boolean };
  if (t === "number") return { value: value as number };
  if (value instanceof Date) return { value: value.toISOString() };
  if (Array.isArray(value)) {
    if (value.every((x) => typeof x === "string")) return { value: value as string[] };
    if (value.every((x) => ["string", "number", "boolean"].includes(typeof x))) {
      return { value: value.map(String) };
    }
    return { complex: value };
  }
  return { complex: value };
}

/** Map a vault file path to a mondview note path (strip a trailing `.md`). */
function toNotePath(filePath: string): string | null {
  const trimmed = filePath.replace(/^\/+/, "").replace(/\/+$/, "");
  const path = trimmed.replace(/\.(md|markdown)$/i, "");
  if (path.length === 0 || path.length > 512) return null;
  if (path.split("/").some((seg) => seg.length === 0 || seg === "." || seg === "..")) return null;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: reject control chars in paths
  if (/[\x00-\x1f]/.test(path)) return null;
  return path;
}

/** Build the import plan from a set of files. Pure; resolves nothing yet. */
export function buildImportPlan(files: ReadonlyArray<ImportFile>): ImportPlan {
  const warnings: ImportWarning[] = [];
  const notes: PlannedNote[] = [];
  let untyped = 0;
  let refsDetected = 0;
  let complexValues = 0;

  // Known target names (path tail, case-insensitive) for ref resolvability.
  const knownNames = new Set<string>();
  for (const file of files) {
    const path = toNotePath(file.path);
    if (path) knownNames.add(displayName(path).toLowerCase());
  }

  for (const file of files) {
    const path = toNotePath(file.path);
    if (!path) {
      warnings.push({
        path: file.path,
        kind: "invalid_path",
        message: `Can't map "${file.path}" to a note path; skipped.`,
      });
      continue;
    }

    const { frontmatter: fmText, body } = splitFrontmatter(file.text);
    let parsed: Record<string, unknown> = {};
    if (fmText !== null && fmText.trim().length > 0) {
      try {
        const result = parseYaml(fmText);
        if (result && typeof result === "object" && !Array.isArray(result)) {
          parsed = result as Record<string, unknown>;
        }
      } catch {
        warnings.push({
          path: file.path,
          kind: "parse_error",
          message: "Frontmatter isn't valid YAML; imported with an empty frontmatter.",
        });
      }
    }

    const fm: Record<string, FrontmatterValue> = {};
    const complex: Record<string, unknown> = {};
    const pendingRefs: PendingRef[] = [];

    for (const [key, value] of Object.entries(parsed)) {
      if (key === "type") continue; // handled below
      // A ref field whose value is a wikilink (or list of them) is deferred.
      if (REF_FIELDS.has(key)) {
        const targets = wikilinkTargets(value);
        if (targets) {
          const multi = Array.isArray(value);
          pendingRefs.push({ field: key, targets, multi });
          refsDetected += targets.length;
          continue;
        }
      }
      const mapped = mapValue(value);
      if ("value" in mapped) {
        fm[key] = mapped.value;
      } else {
        complex[key] = mapped.complex;
        complexValues++;
        warnings.push({
          path: file.path,
          kind: "complex_value",
          message: `"${key}" has a nested value; preserved as raw and round-tripped.`,
        });
      }
    }

    if (Object.keys(complex).length > 0) {
      fm[IMPORT_RAW_KEY] = JSON.stringify(complex);
    }

    const declaredType = typeof parsed.type === "string" ? parsed.type.trim() : "";
    const type = declaredType.length > 0 ? declaredType : IMPORTED_TYPE;
    if (declaredType.length === 0) {
      untyped++;
      warnings.push({
        path: file.path,
        kind: "untyped",
        message: `No type; imported as "${IMPORTED_TYPE}". Re-type it later if you like.`,
      });
    }
    fm.type = type;

    for (const ref of pendingRefs) {
      for (const target of ref.targets) {
        if (!knownNames.has(target.toLowerCase())) {
          warnings.push({
            path: file.path,
            kind: "unresolved_ref",
            message: `${ref.field} -> "${target}" matches no imported note; kept, flagged unknown_ref.`,
          });
        }
      }
    }

    notes.push({ path, type, frontmatter: fm, body, pendingRefs, sourcePath: file.path });
  }

  const refsResolvable = notes
    .flatMap((n) => n.pendingRefs)
    .flatMap((r) => r.targets)
    .filter((t) => knownNames.has(t.toLowerCase())).length;

  return {
    notes,
    warnings,
    stats: { total: notes.length, untyped, refsDetected, refsResolvable, complexValues },
  };
}

/** Wikilink targets for a ref value: a single wikilink or a list of them. */
function wikilinkTargets(value: unknown): ReadonlyArray<string> | null {
  const one = wikilinkTarget(value);
  if (one) return [one];
  if (Array.isArray(value)) {
    const targets = value.map(wikilinkTarget);
    if (targets.length > 0 && targets.every((t): t is string => t !== null)) return targets;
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
