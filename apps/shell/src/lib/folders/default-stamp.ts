/**
 * The default level for new notes, as a rule this browser stamps.
 *
 * What the person makes where no rule covers the place (a note, a folder, an
 * import, an accepted proposal) would be private. With a default of shared or
 * trusted, it gets a visible rule at that level instead: one the person can see
 * in the explorer and change like any other. Nothing is stamped inside a place
 * a rule covers, private included, so a note in a private folder stays private.
 *
 * A folder the made thing brings with it is stamped rather than the note, so the
 * rest of an import into it inherits instead of each note taking a rule. Only a
 * folder nothing was in before: stamping one that already holds notes would share
 * them too, and they were made under another default.
 */

import type { Access, FolderSetting, RuleKind } from "@/lib/api/types";
import { isInSubtree, withAncestors } from "@/lib/notes/paths";
import { accessStateOf, rulesFrom } from "./sharing";

/** What is known of the vault where a stamp is planned. */
export type StampContext = {
  readonly rules: ReadonlyArray<FolderSetting>;
  /** Every place something was: see `occupiedBy`. */
  readonly occupied: ReadonlySet<string>;
  /** Some note's place cannot be read: no folder can be told to be new. */
  readonly placesUnknown: boolean;
};

/** A note or folder just made, by its path. */
export type StampPlace = { readonly path: string; readonly kind: RuleKind };

/** `noteOnly`: a note gets a rule of its own, never one on a folder it brings. */
export type StampOptions = { readonly noteOnly?: boolean };

/** The folders above `path`, top first, and `path` itself when it is a folder. */
function foldersOf({ path, kind }: StampPlace): string[] {
  const parts = path.split("/");
  const out: string[] = [];
  const last = kind === "folder" ? parts.length : parts.length - 1;
  for (let i = 1; i <= last; i++) out.push(parts.slice(0, i).join("/"));
  return out;
}

/**
 * Every place something was: the path of each note, live or in the trash, and of
 * each folder declared, live or in the trash, with every folder above them. A
 * folder in it is not new. Pass every note but the one being made.
 */
export function occupiedBy(paths: Iterable<string | null>): Set<string> {
  return withAncestors([...paths].filter((p): p is string => p !== null));
}

const isNew = (folder: string, ctx: StampContext) =>
  !ctx.placesUnknown && !ctx.occupied.has(folder);

/** Whether a rule covers the place, at any level: it inherits, and nothing is
 *  stamped. A note rule on a folder's name says nothing about the folder. */
export function isCovered(place: StampPlace, rules: ReadonlyArray<FolderSetting>): boolean {
  const state = accessStateOf(place.path, rulesFrom(rules), place.kind);
  return state.own || state.from !== null;
}

/**
 * The rule to stamp for `place` at `level`, or null for none: the level is
 * private, or a rule already covers the place. The topmost folder above it (or
 * it, for a folder) that is new gets the rule; otherwise a note gets one of its
 * own, and a folder that was already there gets none. With `noteOnly`, a note
 * always gets one of its own.
 */
export function defaultStamp(
  place: StampPlace,
  level: Access,
  ctx: StampContext,
  opts: StampOptions = {},
): FolderSetting | null {
  if (level === "private" || isCovered(place, ctx.rules)) return null;
  const folder = opts.noteOnly ? undefined : foldersOf(place).find((f) => isNew(f, ctx));
  if (folder !== undefined) return { folder_path: folder, kind: "folder", access: level };
  return place.kind === "file" ? { folder_path: place.path, kind: "file", access: level } : null;
}

/** Notes counted by the level they would get, where it is not private. */
export type SharedCounts = Readonly<Record<Exclude<Access, "private">, number>>;

/** What a list of new notes would share with agents, made in order, by cause. */
export type StampPreview = {
  /** Shared by the default level: notes, and the folders it brings. */
  readonly notes: number;
  readonly folders: number;
  /** Notes going where a rule already there shares them, by that rule's level. */
  readonly underRules: SharedCounts;
};

/**
 * How many of these new notes would be shared with agents, and why: the default
 * stamping them and the folders they bring, or a rule already covering where they
 * go. What an import preview says before anything is sent. Made in order, as the
 * import makes them, so a folder stamped for one note covers the next.
 */
export function previewStamps(
  paths: ReadonlyArray<string>,
  level: Access,
  ctx: StampContext,
): StampPreview {
  const before = rulesFrom(ctx.rules);
  const rules = [...ctx.rules];
  const occupied = new Set(ctx.occupied);
  const stamped: FolderSetting[] = [];
  const sharedFolders = new Set<string>();
  const stampedFolder = (f: string) =>
    stamped.some((s) => s.kind === "folder" && isInSubtree(s.folder_path, f));
  let notes = 0;
  const underRules = { shared: 0, trusted: 0 };
  for (const path of paths) {
    const ruled = accessStateOf(path, before, "file");
    // A rule already there decides it, private included: the default stamps nothing.
    const covered = ruled.own || ruled.from !== null;
    if (covered && ruled.level !== "private") underRules[ruled.level]++;
    const stamp = defaultStamp({ path, kind: "file" }, level, { ...ctx, rules, occupied });
    if (stamp) {
      stamped.push(stamp);
      rules.push(stamp);
    }
    for (const f of withAncestors([path])) occupied.add(f);
    if (covered) continue;
    const folders = foldersOf({ path, kind: "file" }).filter(stampedFolder);
    // Shared by a stamp: its own, or a folder's this run stamped.
    if (stamp?.kind === "file" || folders.length > 0) {
      notes++;
      for (const f of folders) sharedFolders.add(f);
    }
  }
  return { notes, folders: sharedFolders.size, underRules };
}
