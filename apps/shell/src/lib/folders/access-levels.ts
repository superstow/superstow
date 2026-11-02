import type { Access } from "@/lib/api/types";
import { type AccessState, mayRead } from "@/lib/folders/sharing";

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
    description: "Agents read it and suggest changes for you to review.",
  },
  {
    access: "trusted",
    label: "Trusted",
    description: "Agents read it, and their changes land straight away. Deletes still come to you.",
  },
];

/** What Trusted means once paid time has ended: the mark stays, writes wait. */
export const TRUSTED_LAPSED =
  "Agents read it. Your paid time ended, so their changes come to you until you add time.";

const BY_ACCESS = new Map(ACCESS_LEVELS.map((l) => [l.access, l]));

export function levelInfo(access: Access): AccessLevelInfo {
  // The table covers every member of the union, so this cannot miss.
  return BY_ACCESS.get(access) as AccessLevelInfo;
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
