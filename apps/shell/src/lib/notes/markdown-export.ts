import { zipSync } from "fflate";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import type { Frontmatter, FrontmatterValue } from "@/lib/api/types";
import { displayName, IMPORT_RAW_KEY } from "@/lib/notes/markdown-import";

/**
 * Client-side export: notes -> a markdown-per-note set (YAML frontmatter + body
 * verbatim) plus a manifest (id <-> path and the ref edges), zipped. The inverse
 * of the importer, so an import -> export -> re-import round-trips: ref ids turn
 * back into double-bracket wikilinks and the `_import_raw` passthrough is
 * re-expanded.
 */

const REF_FIELDS: ReadonlySet<string> = new Set(["project", "parent", "supersedes", "related"]);
/** Reserved keys that are superstow-internal and never written to the export. */
const INTERNAL_KEYS: ReadonlySet<string> = new Set([IMPORT_RAW_KEY, "_legacy"]);

export type ExportNote = {
  readonly id: string;
  readonly path: string;
  readonly frontmatter: Frontmatter;
  readonly body: string;
};

export type ManifestEntry = {
  readonly id: string;
  readonly path: string;
  /** Ref field -> its stored value(s), preserving edge identity across a
   *  re-import. Usually target ids; an imported link that never resolved is
   *  kept as the wikilink string it was written as. */
  readonly refs: Record<string, string | ReadonlyArray<string>>;
};

export type ExportManifest = {
  readonly version: 1;
  readonly notes: ReadonlyArray<ManifestEntry>;
};

export type ExportFile = { readonly path: string; readonly text: string };

/** A double-bracket wikilink string for a ref target. */
function wikilink(name: string): string {
  return `[\u005b${name}]]`;
}

/** Rebuild a note's export frontmatter object from its stored frontmatter:
 *  expand `_import_raw`, turn ref ids back into double-bracket wikilinks, and drop
 *  internal keys. */
function exportFrontmatter(
  note: ExportNote,
  nameById: ReadonlyMap<string, string>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(note.frontmatter)) {
    if (INTERNAL_KEYS.has(key)) continue;
    if (REF_FIELDS.has(key)) {
      out[key] = refToWikilink(value, nameById);
      continue;
    }
    out[key] = value;
  }

  // Re-expand the entries the import kept aside. They come back after the
  // fields, not in their first place: the order across the two is not kept.
  const kept = readRaw(note.frontmatter[IMPORT_RAW_KEY]);
  for (const [key, value] of Object.entries(kept)) {
    // Defined rather than assigned, so a key named `__proto__` stays a key.
    Object.defineProperty(out, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
}

/** The kept-aside entries in the raw key's value: YAML text, maybe split into
 *  a list of pieces, or JSON from imports made before that. A corrupt value is
 *  dropped rather than failing the export. */
function readRaw(raw: FrontmatterValue | undefined): Record<string, unknown> {
  const text = Array.isArray(raw) ? raw.join("") : typeof raw === "string" ? raw : "";
  if (text.length === 0) return {};
  const asMapping = (v: unknown) =>
    v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  try {
    return asMapping(JSON.parse(text));
  } catch {
    // Not JSON: the YAML the import writes now.
  }
  try {
    return asMapping(parseYaml(text));
  } catch {
    return {};
  }
}

/** Turn a ref value (id or id list) back into double-bracket wikilink(s). A
 *  value that is no known id (an imported link that never resolved, still the
 *  wikilink as written) passes through unchanged. */
function refToWikilink(
  value: FrontmatterValue,
  nameById: ReadonlyMap<string, string>,
): string | string[] {
  const toLink = (id: string) => {
    const name = nameById.get(id);
    return name ? wikilink(name) : id;
  };
  if (Array.isArray(value)) return value.map((v) => toLink(String(v)));
  return toLink(String(value));
}

/** Render one note to a markdown file (frontmatter + body). */
export function noteToMarkdown(note: ExportNote, nameById: ReadonlyMap<string, string>): string {
  const fm = exportFrontmatter(note, nameById);
  if (Object.keys(fm).length === 0) return note.body;
  const yaml = stringifyYaml(fm);
  return `---\n${yaml}---\n${note.body}`;
}

/** Build the export files + manifest for a set of notes. */
export function exportNotes(notes: ReadonlyArray<ExportNote>): {
  files: ReadonlyArray<ExportFile>;
  manifest: ExportManifest;
} {
  const nameById = new Map<string, string>();
  for (const note of notes) nameById.set(note.id, displayName(note.path));

  const files: ExportFile[] = [];
  const entries: ManifestEntry[] = [];
  for (const note of notes) {
    files.push({ path: `${note.path}.md`, text: noteToMarkdown(note, nameById) });
    const refs: Record<string, string | ReadonlyArray<string>> = {};
    for (const [key, value] of Object.entries(note.frontmatter)) {
      if (REF_FIELDS.has(key) && value !== null) {
        refs[key] = Array.isArray(value) ? value.map(String) : String(value);
      }
    }
    entries.push({ id: note.id, path: note.path, refs });
  }
  return { files, manifest: { version: 1, notes: entries } };
}

/** Zip the export files + manifest.json into a single archive. */
export function zipExport(notes: ReadonlyArray<ExportNote>): Uint8Array {
  const { files, manifest } = exportNotes(notes);
  const enc = new TextEncoder();
  const archive: Record<string, Uint8Array> = {};
  for (const file of files) archive[file.path] = enc.encode(file.text);
  archive["manifest.json"] = enc.encode(JSON.stringify(manifest, null, 2));
  return zipSync(archive);
}

/** Turn an export manifest into the sourcePath -> id map applyImport wants for
 *  idempotent re-import (a note's source path is its export path + `.md`). */
export function manifestToImportMap(manifest: ExportManifest): Map<string, string> {
  const map = new Map<string, string>();
  for (const entry of manifest.notes) map.set(`${entry.path}.md`, entry.id);
  return map;
}
