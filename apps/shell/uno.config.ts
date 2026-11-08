import { defineConfig, presetIcons, presetWind3 } from "unocss";

/**
 * UnoCSS configuration. UnoCSS is the ergonomic surface on top of superstow's
 * existing token system; the role-token contract (declared in
 * tokens-roles.css and supplied by themes/*.css) is unchanged. This file
 * maps utility-class names to `var(--token)` references.
 *
 * Naming conventions:
 * - Surfaces: `page` (deepest), `surface`, `surface-raised`, `sidebar`
 * - Text:     `fg`, `fg-secondary`, `fg-tertiary`
 * - Accent:   `accent` (fills), `accent-ink` (text, edges, rings), `accent-soft`
 * - Status:   `danger`, `danger-soft`, `success`
 * - Hairlines (border only): `hairline-1` / `hairline-2` / `hairline-3`
 *
 * Icons: only `@iconify-json/iconoir` is installed; using any other icon
 * collection name (e.g. `i-lucide-*`) produces a no-op at build time which
 * surfaces as a missing-icon placeholder. This is config-level enforcement
 * of the iconoir-only icon discipline (no mixed sets in the core UI).
 *
 * Iconoir ships geometric glyphs at stroke-width 1.5 but with round caps and
 * joins; the build transform below rewrites those to square caps and miter
 * joins — the deliberate move away from rounded organic forms.
 */

export default defineConfig({
  preflights: [
    {
      // presetWind3 (Tailwind v4-based) expects the browser to have
      // `border-style: solid` as the default so that `border` utilities only
      // need to set the width. Without this, `border` renders nothing because
      // border-style stays at its initial value `none`.
      // Using `border: 0 solid` matches Tailwind v4's own preflight exactly:
      // width=0 so no border shows by default, style=solid so adding any
      // border-width utility (e.g. `border`) immediately shows the border.
      getCSS: () => `*, *::before, *::after { border: 0 solid; }`,
    },
  ],
  // Variants take a colon only (`focus:x`), never a dash. With the default
  // dash separator too, the `focus-ring` shortcut also parsed as the `focus`
  // variant of `ring`, so every element using it drew a default blue 3px
  // ring on any focus, mouse clicks included.
  separators: [":"],
  // UnoCSS reads classes from components only (.tsx and the like) by default.
  // The editor's table controls name an iconoir icon in plain .ts
  // (TABLE_ACTIONS in lib/editor/view.ts), so scan the editor too, or that
  // icon is never generated.
  content: {
    pipeline: {
      include: [/\.(vue|svelte|[jt]sx|mdx?|astro|html)($|\?)/, /src\/lib\/editor\/.*\.ts($|\?)/],
    },
  },
  presets: [
    presetWind3(),
    presetIcons({
      collections: {
        iconoir: () => import("@iconify-json/iconoir/icons.json").then((m) => m.default),
      },
      extraProperties: {
        display: "inline-block",
        "vertical-align": "middle",
      },
      customizations: {
        // Enforce the squared instrument stroke on every iconoir glyph:
        // square caps + miter joins. stroke-width 1.5 is already iconoir's
        // default, so we only rewrite the round cap/join the set ships with.
        transform: (svg) =>
          svg
            .replace(/stroke-linecap="round"/g, 'stroke-linecap="square"')
            .replace(/stroke-linejoin="round"/g, 'stroke-linejoin="miter"'),
      },
    }),
  ],
  theme: {
    colors: {
      page: "var(--color-bg)",
      // The app frame: the one surface behind the top bar and columns. The
      // public site sits on it too, so a page there matches the app.
      frame: "var(--frame)",
      surface: "var(--color-surface)",
      "surface-2": "var(--color-surface-2)",
      "surface-raised": "var(--color-surface-raised)",
      sidebar: "var(--color-sidebar-bg)",
      paper: "var(--color-paper)",
      fg: "var(--color-text)",
      "fg-secondary": "var(--color-text-secondary)",
      "fg-tertiary": "var(--color-text-tertiary)",
      accent: "var(--color-accent)",
      // The accent as text, edges and rings; `accent` itself is for fills.
      // Same value on dark; light needs the deeper ink.
      "accent-ink": "var(--accent-ink)",
      "accent-hi": "var(--accent-hi)",
      "accent-line": "var(--color-accent-line)",
      "on-accent": "var(--on-accent)",
      "accent-soft": "var(--color-accent-soft)",
      "accent-soft-2": "var(--color-accent-soft-2)",
      danger: "var(--color-danger)",
      "danger-soft": "var(--color-danger-soft)",
      success: "var(--color-success)",
      "success-soft": "var(--color-success-soft)",
      warning: "var(--color-warning)",
      "warning-soft": "var(--color-warning-soft)",
      // Ink washes: the foreground colour at a given opacity. Exposed as
      // colours so a wash is `bg-ink-08` rather than an inline
      // `bg-[rgba(255,255,255,0.08)]`, which is invisible on a light canvas.
      "ink-04": "var(--ink-04)",
      "ink-05": "var(--ink-05)",
      "ink-06": "var(--ink-06)",
      "ink-08": "var(--ink-08)",
      "ink-10": "var(--ink-10)",
      "ink-20": "var(--ink-20)",
      "ink-32": "var(--ink-32)",
      "ink-42": "var(--ink-42)",
      "ink-45": "var(--ink-45)",
      "ink-50": "var(--ink-50)",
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
    boxShadow: {
      popover: "var(--shadow-popover)",
      modal: "var(--shadow-modal)",
      paper: "var(--shadow-paper)",
    },
    borderRadius: {
      sm: "var(--radius-sm)",
      md: "var(--radius-md)",
      lg: "var(--radius-lg)",
      // keep full/none pass-through for pill shapes
      full: "9999px",
      none: "0px",
    },
    zIndex: {
      topbar: "var(--z-topbar)",
      toast: "var(--z-toast)",
      modal: "var(--z-modal)",
      "context-menu": "var(--z-context-menu)",
    },
    fontFamily: {
      serif: "var(--font-serif)",
      sans: "var(--font-sans)",
      mono: "var(--font-mono)",
      // The brand face (IBM Plex Serif) — wordmark and brand-type surfaces only.
      brand: "var(--font-brand)",
      // The document reading body — resolves to serif or sans per the
      // body_typeface preference. Distinct name to avoid colliding with the
      // `body` fontSize role (which would make `font-body` ambiguous).
      reading: "var(--body-font)",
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
      eyebrow: ["var(--type-eyebrow)", { lineHeight: "1.3", letterSpacing: "0.13em" }],
      code: ["var(--type-code)", { lineHeight: "1.5" }],
    },
    // presetWind3 reads `duration` and `easing`; the Tailwind names
    // (transitionDuration, transitionTimingFunction) are silently ignored.
    duration: {
      fast: "var(--motion-fast)",
      slow: "var(--motion-slow)",
    },
    easing: {
      superstow: "var(--motion-easing)",
    },
  },
  shortcuts: {
    /** Reusable focus ring matching :focus-visible from global.css. */
    "focus-ring":
      "focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent-ink focus-visible:outline-offset-2",
    /** Token-aware hover surface for interactive rows/buttons. */
    "hover-surface": "hover:bg-surface transition-colors duration-fast ease-superstow",
    /** Compose: a left-aligned interactive row (sidebar items, list entries). */
    "interactive-row":
      "flex items-center gap-2 rounded-sm hover-surface focus-ring transition-colors duration-fast ease-superstow",
    /** Uppercase, tracked, tertiary label used for section eyebrows. */
    "eyebrow-label": "font-mono text-eyebrow text-fg-tertiary uppercase",
    /** Frosted, sticky top-of-page chrome. */
    "topbar-surface":
      "sticky top-0 z-topbar backdrop-blur-[var(--blur-topbar)] bg-frame/92 border-b border-hairline-2",
    /** 2px accent hairline pinned to the very top edge of the workspace shell. */
    "accent-thread": "h-[2px] w-full bg-accent shrink-0",
    /**
     * Shared chrome for every Button variant: layout, font, transitions, focus ring,
     * disabled states. Used as a single scannable token to avoid template-literal
     * class-string interpolation which UnoCSS cannot statically extract.
     */
    "btn-base":
      "inline-flex items-center justify-center gap-2 font-sans leading-none border border-solid rounded-md transition-colors duration-fast ease-superstow cursor-pointer focus-ring disabled:opacity-40 disabled:cursor-not-allowed whitespace-nowrap",
    /** Inset hairline used for the selected pill in `SegmentedControl`. */
    "shadow-seg-on": "shadow-[inset_0_0_0_1px_var(--hairline-2)]",
    /** Showcase chrome — mono · accent · letter-tracked, used for spec headings on `/_design`. */
    "spec-name": "font-mono text-caption text-accent-ink tracking-wide",
    /** Showcase chrome — mono · tertiary · 11px caption for token-row legends. */
    "spec-cap": "font-mono text-[11px] text-fg-tertiary tracking-wider",
    /** Canonical icon sizes — kept centralized to avoid w-3.5/w-4/w-5 drift. */
    "icon-xs": "w-3 h-3 shrink-0",
    "icon-sm": "w-3.5 h-3.5 shrink-0",
    "icon-md": "w-4 h-4 shrink-0",
    "icon-lg": "w-5 h-5 shrink-0",
  },
});
