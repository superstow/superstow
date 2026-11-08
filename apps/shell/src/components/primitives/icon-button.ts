// @unocss-include
import { cva } from "@/lib/variants";

/**
 * Shared styling for recessive square icon-buttons in the chrome — the icon
 * rail and the drawer header. `active` lights the control for the current
 * route/open panel. (The editor's formatting toolbar uses its own cva because
 * its "active" is an accent-coloured toggle, a different semantic.)
 */
export const iconButton = cva(
  "inline-flex items-center justify-center shrink-0 no-underline focus-ring transition-colors duration-fast ease-superstow",
  {
    variants: {
      size: { sm: "w-7 h-7 rounded-sm", md: "w-9 h-9 rounded-md" },
      active: {
        true: "text-fg bg-surface-2",
        false: "text-fg-secondary hover-surface hover:text-fg",
      },
    },
    defaults: { size: "md", active: "false" },
  },
);
