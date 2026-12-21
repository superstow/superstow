import { AccessIcon, iconKind } from "@/components/primitives/AccessIcon";
import type { ContextMenuItem } from "@/components/primitives/ContextMenu";
import type { Access, RuleKind } from "@/lib/api/types";
import { ACCESS_LEVELS, levelInfo, TRUSTED_LAPSED } from "@/lib/folders/access-levels";
import { type AccessRule, accessStateOf, parentLevelOf } from "@/lib/folders/sharing";
import { folderLabel } from "@/lib/notes/display-name";

/**
 * The "Agent access" menu for one row: the three levels with what each
 * does, the current one ticked, and a way back to the parent's level. What
 * a choice does is the caller's: the explorer writes the rule (asking first
 * for a large folder), the landing page's demo changes its sample rules.
 *
 * `choose(null)` means inherit: drop this row's own rule. Without
 * `trustedAllowed` (no paid time) Trusted can't be picked, and a row already
 * trusted from when there was paid time says why it now goes to review.
 */
export function accessLevelItems(
  key: string,
  kind: RuleKind,
  rules: ReadonlyArray<AccessRule>,
  choose: (access: Access | null) => void,
  trustedAllowed = true,
): ContextMenuItem[] {
  const state = accessStateOf(key, rules, kind);
  const items: ContextMenuItem[] = ACCESS_LEVELS.map((level) => {
    const checked = state.own && state.level === level.access;
    const locked = level.access === "trusted" && !trustedAllowed;
    const lockedWhy = checked ? TRUSTED_LAPSED : "Needs paid time.";
    return {
      label: level.label,
      description: locked ? lockedWhy : level.description,
      // The icon beside each level is how the fills get learned.
      trailing: <AccessIcon kind={iconKind(kind)} level={level.access} class="icon-sm" />,
      checked,
      disabled: locked,
      onSelect: () => choose(level.access),
    };
  });
  if (state.own) {
    const parent = parentLevelOf(key, rules, kind);
    const from = accessStateOf(
      key,
      rules.filter((r) => !(r.folderPath === key && r.kind === kind)),
      kind,
    ).from;
    items.push({
      label: from ? `Inherit from ${folderLabel(from)}` : "Inherit (private)",
      description: `Drop this setting and use the parent's: ${levelInfo(parent).label.toLowerCase()}.`,
      checked: false,
      onSelect: () => choose(null),
    });
  } else {
    // Nothing is checked among the levels, so say what applies now. With no
    // rule above either it is private, whatever the default level for new
    // notes says: that is stamped on a note or folder as it is made, so one
    // made before it keeps no rule. Called "Default", this read as that
    // setting and contradicted it.
    const now = levelInfo(state.level).label.toLowerCase();
    items.unshift({
      label: state.from ? `Inherited: ${now}` : `Not set: ${now}`,
      description: state.from
        ? `From ${folderLabel(state.from)}. Pick a level to set one here.`
        : "Nothing above sets a level, and the default level applies only to new notes. Pick one to set it here.",
      checked: true,
      disabled: true,
      onSelect: () => {},
    });
  }
  return items;
}
