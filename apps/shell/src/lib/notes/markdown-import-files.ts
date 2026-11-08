import { unzipSync } from "fflate";
import type { ExportManifest } from "@/lib/notes/markdown-export";
import type { ImportFile } from "@/lib/notes/markdown-import";

/**
 * Turn an uploaded archive or folder into the `ImportFile`s the planner wants.
 * Pure given bytes/strings — the component owns the File/zip plumbing. A
 * superstow export's `manifest.json` is extracted (when present) so a re-import
 * stays idempotent.
 */

const decoder = new TextDecoder();
const MD = /\.(md|markdown)$/i;

/**
 * Markdown files picked up from a selection, plus how many were left out for
 * sitting in a hidden folder (or being a hidden file).
 */
export type ImportSelection = { files: ImportFile[]; hidden: number };

/**
 * Whether a vault-relative path is hidden: any segment starting with `.`, as
 * other markdown editors treat it. That covers app state (`.git/`, an editor settings folder)
 * and other tools' trash folders, none of which the user sees as notes.
 */
export function isHiddenPath(path: string): boolean {
  return path.split("/").some((segment) => segment.startsWith("."));
}

/** Split candidate markdown files into kept and hidden. */
function select(candidates: ImportFile[]): ImportSelection {
  const files = candidates.filter((f) => !isHiddenPath(f.path));
  return { files, hidden: candidates.length - files.length };
}

/** Read a `.zip` archive: markdown entries become files; manifest.json is parsed. */
export function readImportArchive(
  bytes: Uint8Array,
): ImportSelection & { manifest: ExportManifest | null } {
  const entries = unzipSync(bytes);
  const files: ImportFile[] = [];
  let manifest: ExportManifest | null = null;
  for (const [name, data] of Object.entries(entries)) {
    // A directory entry is named with a trailing slash. An empty file is not
    // one: an empty note is still a note, and a folder import keeps it too.
    if (name.endsWith("/")) continue;
    if (name === "manifest.json" || name.endsWith("/manifest.json")) {
      manifest = parseManifest(decoder.decode(data));
      continue;
    }
    if (MD.test(name)) files.push({ path: name.replace(/^\/+/, ""), text: decoder.decode(data) });
  }
  // A zip of a folder has that folder as every entry's first segment; a zip of
  // a folder's contents ("select all, compress") has none, and its first
  // segments are real folders, a hidden one included. Strip only a shared one.
  const root = sharedTopFolder(files.map((f) => f.path));
  const rooted =
    root === null ? files : files.map((f) => ({ ...f, path: f.path.slice(root.length + 1) }));
  return { ...select(rooted), manifest };
}

/** Build files from a picked folder's entries ({relativePath, text}). */
export function filesFromEntries(
  entries: ReadonlyArray<{ relativePath: string; text: string }>,
): ImportSelection {
  return select(
    entries
      .filter((e) => MD.test(e.relativePath))
      .map((e) => ({ path: stripTopFolder(e.relativePath), text: e.text })),
  );
}

/** The first path segment every path shares as a folder, or null. */
function sharedTopFolder(paths: ReadonlyArray<string>): string | null {
  const first = paths[0];
  const slash = first?.indexOf("/") ?? -1;
  if (first === undefined || slash <= 0) return null;
  const top = first.slice(0, slash);
  return paths.every((p) => p.startsWith(`${top}/`)) ? top : null;
}

/** Drop a single leading folder segment (the chosen vault/zip root). */
function stripTopFolder(path: string): string {
  const clean = path.replace(/^\/+/, "");
  const slash = clean.indexOf("/");
  return slash === -1 ? clean : clean.slice(slash + 1);
}

function parseManifest(text: string): ExportManifest | null {
  try {
    const parsed = JSON.parse(text);
    if (parsed && parsed.version === 1 && Array.isArray(parsed.notes)) {
      return parsed as ExportManifest;
    }
  } catch {
    // a missing/garbled manifest just means name-based (non-idempotent) import
  }
  return null;
}
