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

/**
 * Split candidate markdown files into kept and hidden. With `keepsTopFolder`,
 * the first path segment is a folder the user chose by name, so a dot at the
 * start of its own name does not hide it; hidden folders inside it still do.
 * A path in `listed` (an export manifest's notes) is never hidden: it was a
 * note in the account it was exported from, not another tool's hidden file.
 */
function select(
  candidates: ImportFile[],
  keepsTopFolder: boolean,
  listed: ReadonlySet<string> = new Set(),
): ImportSelection {
  const files = candidates.filter(
    (f) => listed.has(f.path) || !isHiddenPath(keepsTopFolder ? belowTopFolder(f.path) : f.path),
  );
  return { files, hidden: candidates.length - files.length };
}

/** The file paths an export manifest lists, as the export zip names them. */
function listedPaths(manifest: ExportManifest): Set<string> {
  return new Set(manifest.notes.map((entry) => `${entry.path}.md`));
}

/**
 * Read a `.zip` archive: markdown entries become files; manifest.json is parsed.
 *
 * Paths are kept as the zip has them, so a zip of a folder imports as that
 * folder. The one exception is superstow's own export re-zipped inside a
 * folder: when every note shares one top folder and a superstow manifest sits
 * directly in it, that folder is dropped so the paths match the manifest again.
 * The export itself has its manifest at the zip root and is never stripped.
 * A kept top folder is treated like a picked folder: a dot at the start of
 * its own name does not hide it. A note the manifest lists is never skipped
 * as hidden, so an export restores in full.
 */
export function readImportArchive(
  bytes: Uint8Array,
): ImportSelection & { manifest: ExportManifest | null } {
  const entries = unzipSync(bytes);
  const files: ImportFile[] = [];
  let manifest: ExportManifest | null = null;
  // The folder holding the manifest: "" at the zip root, null when none.
  let manifestFolder: string | null = null;
  for (const [name, data] of Object.entries(entries)) {
    // A directory entry is named with a trailing slash. An empty file is not
    // one: an empty note is still a note, and a folder import keeps it too.
    if (name.endsWith("/")) continue;
    if (name === "manifest.json" || name.endsWith("/manifest.json")) {
      // Another tool's manifest.json is not ours; it must not displace ours.
      const parsed = parseManifest(decoder.decode(data));
      if (parsed !== null) {
        manifest = parsed;
        manifestFolder = name
          .slice(0, -"manifest.json".length)
          .replace(/^\/+/, "")
          .replace(/\/$/, "");
      }
      continue;
    }
    if (MD.test(name)) files.push({ path: name.replace(/^\/+/, ""), text: decoder.decode(data) });
  }
  const root = sharedTopFolder(files.map((f) => f.path));
  if (root !== null && root === manifestFolder && manifest !== null) {
    const rooted = files.map((f) => ({ ...f, path: f.path.slice(root.length + 1) }));
    return { ...select(rooted, false, listedPaths(manifest)), manifest };
  }
  // Manifest paths are relative to its own folder, so they name these paths
  // only when the manifest sits at the zip root.
  const listed = manifest !== null && manifestFolder === "" ? listedPaths(manifest) : undefined;
  return { ...select(files, root !== null, listed), manifest };
}

/** A file from a picked folder: its path inside the pick, and how to read it. */
export type PickedEntry = {
  readonly relativePath: string;
  readonly read: () => Promise<string>;
};

/**
 * Read a picked folder's markdown files. The picked folder stays the first
 * segment of every path, so it imports as a folder with its subfolders inside
 * it. It was chosen by name, so a dot at the start of its own name does not
 * hide it; hidden folders inside it are still skipped.
 *
 * Which files to keep is decided by name and path alone, before anything is
 * read: a vault's attachments and other tools' hidden folders can be most of
 * its size, and none of them become notes.
 */
export async function readPickedFolder(
  entries: ReadonlyArray<PickedEntry>,
): Promise<ImportSelection> {
  const kept: Array<{ path: string; entry: PickedEntry }> = [];
  let hidden = 0;
  for (const entry of entries) {
    if (!MD.test(entry.relativePath)) continue;
    const path = entry.relativePath.replace(/^\/+/, "");
    if (isHiddenPath(belowTopFolder(path))) hidden++;
    else kept.push({ path, entry });
  }
  const files = await Promise.all(
    kept.map(async ({ path, entry }) => ({ path, text: await entry.read() })),
  );
  return { files, hidden };
}

/** The first path segment every path shares as a folder, or null. */
function sharedTopFolder(paths: ReadonlyArray<string>): string | null {
  const first = paths[0];
  const slash = first?.indexOf("/") ?? -1;
  if (first === undefined || slash <= 0) return null;
  const top = first.slice(0, slash);
  return paths.every((p) => p.startsWith(`${top}/`)) ? top : null;
}

/** A path without its first folder segment (the picked folder). */
function belowTopFolder(path: string): string {
  const slash = path.indexOf("/");
  return slash === -1 ? path : path.slice(slash + 1);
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
