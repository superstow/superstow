import { defineConfig, presetIcons, presetWind3 } from "unocss";

/**
 * UnoCSS configuration. UnoCSS is the ergonomic surface on top of mondview's
 * existing token system; the role-token contract (declared in
 * tokens-roles.css and supplied by themes/*.css) is unchanged. This file
 * maps utility-class names to `var(--token)` references.
 *
 * Naming conventions:
 * - Surfaces: `page` (deepest), `surface`, `surface-raised`, `sidebar`
 * - Text:     `fg`, `fg-secondary`, `fg-tertiary`
 * - Accent:   `accent`, `accent-soft`
 * - Status:   `danger`, `danger-soft`, `success`
 * - Hairlines (border only): `hairline-1` / `hairline-2` / `hairline-3`
 *
 * Icons: only `@iconify-json/lucide` is installed; using any other icon
 * collection name (e.g. `i-phosphor-*`) produces a no-op at build time
 * which surfaces as a missing-icon placeholder. This is config-level
 * enforcement of the lucide-only icon discipline.
 */

export default defineConfig({
  presets: [
    presetWind3(),
    presetIcons({
      collections: {
        lucide: () => import("@iconify-json/lucide/icons.json").then((m) => m.default),
      },
      extraProperties: {
        display: "inline-block",
        "vertical-align": "middle",
      },
    }),
  ],
  theme: {
    colors: {
      page: "var(--color-bg)",
      surface: "var(--color-surface)",
      "surface-raised": "var(--color-surface-raised)",
      sidebar: "var(--color-sidebar-bg)",
      fg: "var(--color-text)",
      "fg-secondary": "var(--color-text-secondary)",
      "fg-tertiary": "var(--color-text-tertiary)",
      accent: "var(--color-accent)",
      "accent-soft": "var(--color-accent-soft)",
      danger: "var(--color-danger)",
      "danger-soft": "var(--color-danger-soft)",
      success: "var(--color-success)",
      // Hairlines are exposed as colors too (for `bg-hairline-N` on dividers
      // and similar). borderColor entries below alias the same values for
      // border-utility ergonomics.
      "hairline-1": "var(--hairline-1)",
      "hairline-2": "var(--hairline-2)",
      "hairline-3": "var(--hairline-3)",
    },
    borderColor: {
      "hairline-1": "var(--hairline-1)",
      "hairline-2": "var(--hairline-2)",
      "hairline-3": "var(--hairline-3)",
    },
    fontFamily: {
      serif: "var(--font-serif)",
      sans: "var(--font-sans)",
      mono: "var(--font-mono)",
    },
    fontSize: {
      hero: ["var(--type-hero)", { lineHeight: "1.05", letterSpacing: "-0.018em" }],
      display: ["var(--type-display)", { lineHeight: "1.1", letterSpacing: "-0.014em" }],
      h1: ["var(--type-h1)", { lineHeight: "1.15", letterSpacing: "-0.012em" }],
      h2: ["var(--type-h2)", { lineHeight: "1.25", letterSpacing: "-0.008em" }],
      h3: ["var(--type-h3)", { lineHeight: "1.35", letterSpacing: "-0.004em" }],
      prose: ["var(--type-prose)", { lineHeight: "1.75" }],
      body: ["var(--type-body)", { lineHeight: "1.4" }],
      ui: ["var(--type-ui)", { lineHeight: "1.4" }],
      caption: ["var(--type-caption)", { lineHeight: "1.45" }],
      eyebrow: ["var(--type-eyebrow)", { lineHeight: "1.3", letterSpacing: "0.06em" }],
      code: ["var(--type-code)", { lineHeight: "1.5" }],
    },
    transitionDuration: {
      fast: "var(--motion-fast)",
      slow: "var(--motion-slow)",
    },
    transitionTimingFunction: {
      mondview: "var(--motion-easing)",
    },
  },
  shortcuts: {
    /** Reusable focus ring matching :focus-visible from global.css. */
    "focus-ring":
      "focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-2",
  },
});
