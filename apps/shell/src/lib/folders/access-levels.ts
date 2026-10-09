import type { Access } from "@/lib/api/types";

/**
 * How each agent access level is named and explained, wherever a person picks
 * or reads one: the explorer's Agent access menu, the row badges and the
 * Settings card. One table, so the words cannot drift between them.
 */
export type AccessLevelInfo = {
  readonly access: Access;
  readonly label: string;
  /** One line on what the level lets agents do. */
  readonly description: string;
  readonly icon: string;
};

export const ACCESS_LEVELS: ReadonlyArray<AccessLevelInfo> = [
  {
    access: "private",
    label: "Private",
    description: "Agents can't see it.",
    icon: "i-iconoir-eye-closed",
  },
  {
    access: "shared",
    label: "Shared",
    description: "Agents read it and suggest changes for you to review.",
    icon: "i-iconoir-eye",
  },
  {
    access: "trusted",
    label: "Trusted",
    description: "Agents read it and their changes land straight away. Deletes still come to you.",
    icon: "i-iconoir-shield-check",
  },
];

const BY_ACCESS = new Map(ACCESS_LEVELS.map((l) => [l.access, l]));

export function levelInfo(access: Access): AccessLevelInfo {
  // The table covers every member of the union, so this cannot miss.
  return BY_ACCESS.get(access) as AccessLevelInfo;
}
