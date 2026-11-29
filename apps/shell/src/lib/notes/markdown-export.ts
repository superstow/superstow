import { zipSync } from "fflate";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import type { Frontmatter, FrontmatterValue } from "@/lib/api/types";
import { IMPORT_RAW_KEY } from "@/lib/notes/frontmatter-yaml";
import { frontmatterLinks } from "@/lib/notes/links";
import { firstFreePath, TakenPaths } from "@/lib/notes/paths";

/**
 * Client-side export: notes -> a markdown-per-note set (YAML frontmatter + body
 * verbatim) plus a manifest (id <-> path and the link edges), zipped. The
 * inverse of the importer, so an import -> export -> re-import round-trips:
 * frontmatter links are stored as written and exported the same way, and the
 * `_import_raw` passthrough is re-expanded.
 */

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
  /** Key -> its stored value(s), for each key holding a frontmatter link. */
  readonly refs: Record<string, string | ReadonlyArray<string>>;
};

export type ExportManifest = {
  readonly version: 1;
  readonly notes: ReadonlyArray<ManifestEntry>;
};

export type ExportFile = { readonly path: string; readonly text: string };

/** A note written under another name than its own, because an earlier note in
 *  the export already had its path. */
export type ExportRename = { readonly id: string; readonly from: string; readonly to: string };

/** Rebuild a note's export frontmatter object from its stored frontmatter:
 *  expand `_import_raw` and drop internal keys. Everything else, links
 *  included, is written as stored. */
function exportFrontmatter(note: ExportNote): Record<string, unknown> {
  const out: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(note.frontmatter)) {
    if (INTERNAL_KEYS.has(key)) continue;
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

/** Render one note to a markdown file (frontmatter + body). */
export function noteToMarkdown(note: ExportNote): string {
  const fm = exportFrontmatter(note);
  if (Object.keys(fm).length === 0) return note.body;
  const yaml = stringifyYaml(fm);
  return `---\n${yaml}---\n${note.body}`;
}

/**
 * Build the export files + manifest for a set of notes. Every note is written:
 * where two share a path (compared ignoring case, as links and most file
 * systems compare them), the first keeps it and each later one is written
 * under the next free name, in the files and the manifest alike, and listed in
 * `renamed`. Callers pass the oldest note first, so it is the one that keeps
 * its path, as it does when a vault is repaired on opening.
 */
export function exportNotes(notes: ReadonlyArray<ExportNote>): {
  files: ReadonlyArray<ExportFile>;
  manifest: ExportManifest;
  renamed: ReadonlyArray<ExportRename>;
} {
  const files: ExportFile[] = [];
  const entries: ManifestEntry[] = [];
  const renamed: ExportRename[] = [];
  // Every path in the export is held from the start, so an extra is never
  // named after a note that comes later.
  const taken = new TakenPaths(notes.map((n) => n.path));
  const written = new TakenPaths();
  for (const note of notes) {
    let path = note.path;
    if (written.has(path)) {
      path = firstFreePath(path, taken);
      taken.add(path);
      renamed.push({ id: note.id, from: note.path, to: path });
    }
    written.add(path);
    files.push({ path: `${path}.md`, text: noteToMarkdown(note) });
    const refs: Record<string, string | ReadonlyArray<string>> = {};
    for (const { key } of frontmatterLinks(note.frontmatter)) {
      const value = note.frontmatter[key];
      if (value != null) refs[key] = Array.isArray(value) ? value.map(String) : String(value);
    }
    entries.push({ id: note.id, path, refs });
  }
  return { files, manifest: { version: 1, notes: entries }, renamed };
}

/** Zip the export files + manifest.json into a single archive, with the notes
 *  written under another name (see `exportNotes`). */
export function zipExport(notes: ReadonlyArray<ExportNote>): {
  zip: Uint8Array;
  renamed: ReadonlyArray<ExportRename>;
} {
  const { files, manifest, renamed } = exportNotes(notes);
  const enc = new TextEncoder();
  const archive: Record<string, Uint8Array> = {};
  for (const file of files) archive[file.path] = enc.encode(file.text);
  archive["manifest.json"] = enc.encode(JSON.stringify(manifest, null, 2));
  return { zip: zipSync(archive), renamed };
}

/** Turn an export manifest into the sourcePath -> id map applyImport wants for
 *  idempotent re-import (a note's source path is its export path + `.md`). */
export function manifestToImportMap(manifest: ExportManifest): Map<string, string> {
  const map = new Map<string, string>();
  for (const entry of manifest.notes) map.set(`${entry.path}.md`, entry.id);
  return map;
}
