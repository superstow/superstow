/**
 * Theme registry. Adding a theme means:
 *   1. Drop a CSS file at src/styles/themes/<id>.css with the
 *      `[data-theme="<id>"] { ... }` block defining every role token.
 *   2. Import that file from src/app.tsx (alongside the other themes).
 *   3. Add one entry to THEMES below.
 *   4. Update the REGISTERED allowlist in src/entry-server.tsx (the pre-paint
 *      bootstrap script's inline copy).
 *
 * Components never reference theme ids. They reference role tokens only.
 */

export type ThemeFamily = "mondview" | "nord" | "catppuccin";
export type ThemeMode = "light" | "dark";

export type ThemeMeta = {
  readonly id: ThemeId;
  readonly family: ThemeFamily;
  readonly mode: ThemeMode;
  readonly displayName: string;
};

export type ThemeId = "mondview-light" | "mondview-dark";

/** The set of themes shipped with this build. v1 ships mondview-native only. */
export const THEMES: Record<ThemeId, ThemeMeta> = {
  "mondview-light": {
    id: "mondview-light",
    family: "mondview",
    mode: "light",
    displayName: "Mondview Light",
  },
  "mondview-dark": {
    id: "mondview-dark",
    family: "mondview",
    mode: "dark",
    displayName: "Mondview Dark",
  },
};

export const THEME_IDS = Object.keys(THEMES) as readonly ThemeId[];

/**
 * The family whose light/dark variants `system` resolves to. Stays at
 * "mondview" until a different family becomes the product's default.
 */
const SYSTEM_FAMILY: ThemeFamily = "mondview";

export type ThemePreference = "system" | ThemeId;

/** Resolve a stored preference (which may be `"system"`) to a concrete theme id. */
export function resolveTheme(pref: ThemePreference): ThemeId {
  if (pref !== "system" && pref in THEMES) {
    return pref;
  }
  const prefersLight =
    typeof window !== "undefined" && window.matchMedia("(prefers-color-scheme: light)").matches;
  const targetMode: ThemeMode = prefersLight ? "light" : "dark";
  // Find the SYSTEM_FAMILY variant matching prefers-color-scheme.
  for (const meta of Object.values(THEMES)) {
    if (meta.family === SYSTEM_FAMILY && meta.mode === targetMode) {
      return meta.id;
    }
  }
  // Fallback (cannot happen given the registry guarantees, but keeps TS happy).
  return "mondview-dark";
}

const STORAGE_KEY = "mv-ui";

export type UiPrefs = {
  theme?: ThemePreference;
  reduceMotion?: "system" | "always";
  readingWidth?: number;
  sectionMarkers?: "on" | "off";
  fontScale?: 90 | 100 | 110;
  /** Reading typeface for the document body. Default `"serif"`. */
  bodyTypeface?: "serif" | "sans";
  /** Note-explorer sidebar collapsed in the workspace shell. */
  sidebarCollapsed?: boolean;
  /** Right-hand info drawer open in the workspace shell. */
  infoPanelOpen?: boolean;
  /**
   * Folder paths the explorer holds open. A folder not listed renders
   * collapsed — the thoughtful default — so a vault with many directories doesn't
   * open as a wall of expanded trees.
   */
  expandedFolders?: string[];
};

function readPrefs(): UiPrefs {
  if (typeof localStorage === "undefined") return {};
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}") as UiPrefs;
  } catch {
    return {};
  }
}

function writePrefs(prefs: UiPrefs): void {
  if (typeof localStorage === "undefined") return;
  localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs));
}

/** Set the theme preference, persist it, and apply it to the document. */
export function applyTheme(pref: ThemePreference): ThemeId {
  const resolved = resolveTheme(pref);
  if (typeof document !== "undefined") {
    document.documentElement.dataset.theme = resolved;
  }
  const prefs = readPrefs();
  prefs.theme = pref;
  writePrefs(prefs);
  return resolved;
}

/** Read the stored preference; defaults to `"system"`. */
export function getThemePreference(): ThemePreference {
  return readPrefs().theme ?? "system";
}

/** Read all stored UI preferences. */
export function getUiPrefs(): UiPrefs {
  return readPrefs();
}

export function applyReduceMotion(r: "system" | "always"): void {
  if (typeof document !== "undefined") {
    if (r === "always") {
      document.documentElement.dataset.reduceMotion = "always";
    } else {
      delete document.documentElement.dataset.reduceMotion;
    }
  }
  const prefs = readPrefs();
  prefs.reduceMotion = r;
  writePrefs(prefs);
}

/**
 * Persist the sidebar collapse state. Mirrors `applyReduceMotion`: writes the
 * pref and reflects it on `document.documentElement` so CSS could react.
 * The shell seeds its signal from `getUiPrefs()` in `onMount` (server renders
 * expanded) to avoid a hydration flash.
 */
export function applySidebarCollapsed(collapsed: boolean): void {
  if (typeof document !== "undefined") {
    if (collapsed) {
      document.documentElement.dataset.sidebar = "collapsed";
    } else {
      delete document.documentElement.dataset.sidebar;
    }
  }
  const prefs = readPrefs();
  prefs.sidebarCollapsed = collapsed;
  writePrefs(prefs);
}

/** Persist the info-drawer open state. */
export function applyInfoPanelOpen(open: boolean): void {
  const prefs = readPrefs();
  prefs.infoPanelOpen = open;
  writePrefs(prefs);
}

/** Read the explorer's persisted open-folder set. */
export function getExpandedFolders(): ReadonlyArray<string> {
  return readPrefs().expandedFolders ?? [];
}

/** Persist the explorer's open-folder set. */
export function applyExpandedFolders(paths: ReadonlySet<string>): void {
  const prefs = readPrefs();
  prefs.expandedFolders = [...paths];
  writePrefs(prefs);
}

/**
 * Set the reading typeface for the document body. Default `"serif"` leaves the
 * attribute absent (no flash); `"sans"` flips `--body-font` for the reading
 * column only. Mirrors `applyFontScale`.
 */
export function applyBodyTypeface(t: "serif" | "sans"): void {
  if (typeof document !== "undefined") {
    if (t === "sans") {
      document.documentElement.dataset.bodyTypeface = "sans";
    } else {
      delete document.documentElement.dataset.bodyTypeface;
    }
  }
  const prefs = readPrefs();
  prefs.bodyTypeface = t;
  writePrefs(prefs);
}

export function applyFontScale(s: 90 | 100 | 110): void {
  if (typeof document !== "undefined") {
    if (s === 100) {
      delete document.documentElement.dataset.fontScale;
    } else {
      document.documentElement.dataset.fontScale = String(s);
    }
  }
  const prefs = readPrefs();
  prefs.fontScale = s;
  writePrefs(prefs);
}

/**
 * Install a listener that re-applies the resolved theme when the OS-level
 * `prefers-color-scheme` flips. Only matters while the stored preference is
 * `"system"` — explicit theme ids are independent of the OS setting.
 *
 * Returns a cleanup function. Safe to call during SSR (no-ops if `window`
 * isn't available).
 */
export function watchSystemTheme(): () => void {
  if (typeof window === "undefined") return () => {};
  const mql = window.matchMedia("(prefers-color-scheme: light)");
  const handler = () => {
    if (getThemePreference() === "system") {
      document.documentElement.dataset.theme = resolveTheme("system");
    }
  };
  mql.addEventListener("change", handler);
  return () => mql.removeEventListener("change", handler);
}
