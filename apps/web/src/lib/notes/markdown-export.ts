import { zipSync } from "fflate";
import { stringify as stringifyYaml } from "yaml";
import type { Frontmatter, FrontmatterValue } from "@/lib/api/types";
import { displayName, IMPORT_RAW_KEY, IMPORTED_TYPE } from "@/lib/notes/markdown-import";

/**
 * Client-side export: notes -> a markdown-per-note set (YAML frontmatter + body
 * verbatim) plus a manifest (id <-> path and the ref edges), zipped. The inverse
 * of the importer, so an import -> export -> re-import round-trips: ref ids turn
 * back into double-bracket wikilinks, the `_import_raw` passthrough is re-expanded,
 * and the synthetic `imported` type (given to untyped notes) is dropped again.
 */

const REF_FIELDS: ReadonlySet<string> = new Set(["project", "parent", "supersedes", "related"]);
/** Reserved keys that are mondview-internal and never written to the export. */
const INTERNAL_KEYS: ReadonlySet<string> = new Set([IMPORT_RAW_KEY, "_legacy", "type"]);

export type ExportNote = {
  readonly id: string;
  readonly path: string;
  readonly type: string;
  readonly frontmatter: Frontmatter;
  readonly body: string;
};

export type ManifestEntry = {
  readonly id: string;
  readonly path: string;
  readonly type: string;
  /** Ref field -> target id(s), preserving edge identity across a re-import. */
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
 *  expand `_import_raw`, turn ref ids back into double-bracket wikilinks, drop internal keys,
 *  and keep `type` only when it isn't the synthetic `imported` sentinel. */
function exportFrontmatter(
  note: ExportNote,
  nameById: ReadonlyMap<string, string>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  // Real type first (untyped notes carry the `imported` sentinel -> omit it).
  if (note.type !== IMPORTED_TYPE) out.type = note.type;

  for (const [key, value] of Object.entries(note.frontmatter)) {
    if (INTERNAL_KEYS.has(key)) continue;
    if (REF_FIELDS.has(key)) {
      out[key] = refToWikilink(value, nameById);
      continue;
    }
    out[key] = value;
  }

  // Re-expand the preserved nested/mixed values.
  const raw = note.frontmatter[IMPORT_RAW_KEY];
  if (typeof raw === "string" && raw.length > 0) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") Object.assign(out, parsed);
    } catch {
      // a corrupt passthrough blob is dropped rather than failing the export
    }
  }
  return out;
}

/** Turn a ref value (id or id list) back into double-bracket wikilink(s). */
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
    entries.push({ id: note.id, path: note.path, type: note.type, refs });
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
