import { unzipSync } from "fflate";
import type { ExportManifest } from "@/lib/notes/markdown-export";
import type { ImportFile } from "@/lib/notes/markdown-import";

/**
 * Turn an uploaded archive or folder into the `ImportFile`s the planner wants.
 * Pure given bytes/strings — the component owns the File/zip plumbing. A
 * mondview export's `manifest.json` is extracted (when present) so a re-import
 * stays idempotent.
 */

const decoder = new TextDecoder();
const MD = /\.(md|markdown)$/i;

/** Read a `.zip` archive: markdown entries become files; manifest.json is parsed. */
export function readImportArchive(bytes: Uint8Array): {
  files: ImportFile[];
  manifest: ExportManifest | null;
} {
  const entries = unzipSync(bytes);
  const files: ImportFile[] = [];
  let manifest: ExportManifest | null = null;
  for (const [name, data] of Object.entries(entries)) {
    if (name.endsWith("/") || data.length === 0) continue; // directory entry
    if (name === "manifest.json" || name.endsWith("/manifest.json")) {
      manifest = parseManifest(decoder.decode(data));
      continue;
    }
    if (MD.test(name)) files.push({ path: stripTopFolder(name), text: decoder.decode(data) });
  }
  return { files, manifest };
}

/** Build files from a picked folder's entries ({relativePath, text}). */
export function filesFromEntries(
  entries: ReadonlyArray<{ relativePath: string; text: string }>,
): ImportFile[] {
  return entries
    .filter((e) => MD.test(e.relativePath))
    .map((e) => ({ path: stripTopFolder(e.relativePath), text: e.text }));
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
