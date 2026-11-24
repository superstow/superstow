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
 * superstow frontmatter (modeled fields get schema treatment downstream, the
 * rest are preserved as-is). Values the wire shape can't hold (nested objects,
 * mixed-type lists) are preserved verbatim as JSON under the reserved
 * `_import_raw` key and re-expanded on export, so nothing is dropped.
 */

/** A file handed to the importer: a vault-relative path and its raw text. */
export type ImportFile = {
  readonly path: string;
  readonly text: string;
};

/** Reserved key holding frontmatter values the wire shape can't carry (nested
 *  objects, mixed lists), JSON-encoded, so export can reconstruct them. */
export const IMPORT_RAW_KEY = "_import_raw";

/** The built-in ref fields whose double-bracket wikilink values resolve to note ids. */
const REF_FIELDS: ReadonlySet<string> = new Set(["project", "parent", "supersedes", "related"]);

export type ImportWarningKind =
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
  /** The wikilink strings as written (with aliases if any), in the same order
   *  as `targets`. Kept verbatim for targets that never resolve. */
  readonly rawTargets: ReadonlyArray<string>;
  /** True if the field is multi-valued (a ref list like `related`). */
  readonly multi: boolean;
};

export type PlannedNote = {
  /** superstow note path (folders preserved, trailing `.md` stripped). */
  readonly path: string;
  /** Frontmatter as written. Ref fields hold their wikilinks as written; the
   *  apply step rewrites resolved ones to ids and leaves unresolved ones alone. */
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
    readonly refsDetected: number;
    readonly refsResolvable: number;
    /** Notes carrying unmodeled frontmatter (a note with several nested
     *  values counts once). */
    readonly complexNotes: number;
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

/** Map a vault file path to a superstow note path (strip a trailing `.md`). */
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
  let refsDetected = 0;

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
      // A ref field whose value is a wikilink (or list of them) stays in the
      // frontmatter as written; the apply step rewrites resolved ones to ids.
      if (REF_FIELDS.has(key)) {
        const ref = wikilinkTargets(value);
        if (ref) {
          const multi = Array.isArray(value);
          pendingRefs.push({
            field: key,
            targets: ref.targets,
            rawTargets: ref.rawTargets,
            multi,
          });
          refsDetected += ref.targets.length;
          fm[key] = ref.raw;
          continue;
        }
      }
      const mapped = mapValue(value);
      if ("value" in mapped) {
        fm[key] = mapped.value;
      } else {
        complex[key] = mapped.complex;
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

    for (const ref of pendingRefs) {
      for (const target of ref.targets) {
        if (!knownNames.has(target.toLowerCase())) {
          warnings.push({
            path: file.path,
            kind: "unresolved_ref",
            message: `${ref.field} -> "${target}" matches no imported note; kept as written.`,
          });
        }
      }
    }

    notes.push({ path, frontmatter: fm, body, pendingRefs, sourcePath: file.path });
  }

  const refsResolvable = notes
    .flatMap((n) => n.pendingRefs)
    .flatMap((r) => r.targets)
    .filter((t) => knownNames.has(t.toLowerCase())).length;

  return {
    notes,
    warnings,
    stats: {
      total: notes.length,
      refsDetected,
      refsResolvable,
      complexNotes: notes.filter(hasUnmodeledFrontmatter).length,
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
