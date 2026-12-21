import type { Access } from "@/lib/api/types";
import { onceTimeOnSale } from "@/lib/billing/plans";
import { type AccessState, mayRead } from "@/lib/folders/sharing";
import type { DefaultLevelPreview } from "@/lib/transport/types";
import type { MoveEffect, NarrowerLevel } from "./plan";

/**
 * How each agent access level is named and explained, wherever a person picks
 * or reads one: the explorer's Agent access menu, the row marks, the note
 * header and the Settings card. One table, so the words cannot drift between
 * them. The visual mark is `AccessIcon`.
 */
export type AccessLevelInfo = {
  readonly access: Access;
  readonly label: string;
  /** One line on what the level lets agents do. */
  readonly description: string;
};

export const ACCESS_LEVELS: ReadonlyArray<AccessLevelInfo> = [
  {
    access: "private",
    label: "Private",
    description: "Agents can't see it.",
  },
  {
    access: "shared",
    label: "Shared",
    description: "Agents read it and propose changes for you to review.",
  },
  {
    access: "trusted",
    label: "Trusted",
    description: "Agents read it, and their changes land straight away. Agents can't delete notes.",
  },
];

/** What Trusted means once paid time has ended: the mark stays, writes wait. */
export const TRUSTED_LAPSED = `Agents read it. Your paid time ended, so their changes come to you${onceTimeOnSale(
  " until you add time",
  " for review",
)}.`;

const BY_ACCESS = new Map(ACCESS_LEVELS.map((l) => [l.access, l]));

export function levelInfo(access: Access): AccessLevelInfo {
  // The table covers every member of the union, so this cannot miss.
  return BY_ACCESS.get(access) as AccessLevelInfo;
}

/** What to tell the person after a move or restore changed or held an item's level. */
export function moveNotice(effect: MoveEffect, name: string, dest: string | null): string {
  switch (effect) {
    case "stayed-private":
      return dest === null
        ? `"${name}" stayed private.`
        : `"${name}" stayed private. It's now in "${dest}", which agents can read.`;
    case "now-private":
      return dest === null
        ? `"${name}" is now private. It was shared by the folder it left.`
        : `"${name}" is now private, because "${dest}" is private.`;
    case "inside-now-private":
      return `Everything in "${name}" is now private, because "${dest}" is private.`;
    case "now-trusted":
      return `"${name}" is now trusted, like "${dest}". Agents' changes to it land without review.`;
    // A folder and its same-named note share one key, and the folder kept it.
    case "note-now-private":
      return noteGaveWay(name, dest, "private");
    case "note-now-shared":
      return noteGaveWay(name, dest, "shared");
    // The same key, where the note was the stricter one.
    case "folder-now-private":
      return folderGaveWay(name, dest, "private");
    case "folder-now-shared":
      return folderGaveWay(name, dest, "shared");
  }
}

/**
 * How to change a same-path narrowing back. One key holds one level, and the
 * narrowed one keeps it after a rename, so a rename alone is not enough: the
 * item has to be set again under its own name.
 */
function undoNarrowing(item: "note" | "folder", level: NarrowerLevel): string {
  const again = level === "private" ? `share the ${item} again` : `make the ${item} trusted again`;
  return `Rename one of them, then ${again}.`;
}

/** A note narrowed to the level of the folder of its name. */
function noteGaveWay(name: string, dest: string | null, level: NarrowerLevel): string {
  return `The note "${name}" is now ${level}, because the folder "${name}" kept its ${level} level${dest === null ? "" : ` in "${dest}"`}. ${undoNarrowing("note", level)}`;
}

/** A folder narrowed to the level of the note of its name. */
function folderGaveWay(name: string, dest: string | null, level: NarrowerLevel): string {
  return `The folder "${name}" is now ${level}, because the note "${name}"${dest === null ? "" : ` in "${dest}"`} is ${level}. ${undoNarrowing("folder", level)}`;
}

/** What a row shows for its access: the mark's level, whether it is
 *  inherited, where it is set ("set here", "from projects", "inherited"),
 *  and the full words for its label. */
export type AccessMarkSpec = {
  readonly level: Access;
  readonly inherited: boolean;
  readonly where: string;
  readonly label: string;
};

/**
 * The mark a row carries, or null for none.
 *
 * Readable levels always show: bright where the row sets them, dim where they
 * are inherited, so a note in a shared folder no longer looks private.
 * Private is the default and draws nothing, except a private rule under a
 * readable parent: an exception that cannot be seen is the one a person
 * forgets. `parentLevel` is what the row would inherit without its own rule;
 * a thunk, because only that one case needs it and working it out walks the
 * rules.
 * `nameOf` turns the key a level comes from into words.
 */
export function accessMarkFor(
  state: AccessState,
  parentLevel: () => Access,
  nameOf: (key: string) => string,
): AccessMarkSpec | null {
  const { label } = levelInfo(state.level);
  if (state.level === "private" && (!state.own || !mayRead(parentLevel()))) return null;
  if (state.own) {
    return { level: state.level, inherited: false, where: "set here", label: `${label}, set here` };
  }
  const from = state.from ? `from ${nameOf(state.from)}` : null;
  return {
    level: state.level,
    inherited: true,
    where: from ?? "inherited",
    label: from ? `${label}, inherited, ${from}` : `${label}, inherited`,
  };
}

/**
 * The level one new note gets, from the default's preview of its path: a rule
 * covering it decides, a readable one included; otherwise the default stamps
 * it, or it stays private (no rule, a private default, no paid time for a
 * Trusted one, or no path at all).
 */
export function levelOfNewNote(preview: DefaultLevelPreview): Access {
  if (preview.underRules.trusted > 0) return "trusted";
  if (preview.underRules.shared > 0) return "shared";
  return preview.notes > 0 ? preview.level : "private";
}

/** Where a new note will be once accepted, said before the accept. */
export function arrivalText(level: Access): string {
  const { label, description } = levelInfo(level);
  return `Accepted, it will be ${label}. ${description}`;
}
