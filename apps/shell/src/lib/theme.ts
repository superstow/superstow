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

import { MAX_TABS } from "@/lib/notes/open-tabs";

export type ThemeFamily = "remstow" | "nord" | "catppuccin";
export type ThemeMode = "light" | "dark";

export type ThemeMeta = {
  readonly id: ThemeId;
  readonly family: ThemeFamily;
  readonly mode: ThemeMode;
  readonly displayName: string;
};

export type ThemeId = "remstow-light" | "remstow-dark";

/** The set of themes shipped with this build. v1 ships remstow-native only. */
export const THEMES: Record<ThemeId, ThemeMeta> = {
  "remstow-light": {
    id: "remstow-light",
    family: "remstow",
    mode: "light",
    displayName: "Light",
  },
  "remstow-dark": {
    id: "remstow-dark",
    family: "remstow",
    mode: "dark",
    displayName: "Dark",
  },
};

export const THEME_IDS = Object.keys(THEMES) as readonly ThemeId[];

/**
 * The family whose light/dark variants `system` resolves to. Stays at
 * "remstow" until a different family becomes the product's default.
 */
const SYSTEM_FAMILY: ThemeFamily = "remstow";

export type ThemePreference = "system" | ThemeId;

/** Whether the OS asks for light, or `false` where that cannot be asked. */
function systemPrefersLight(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  try {
    return window.matchMedia("(prefers-color-scheme: light)").matches;
  } catch {
    return false;
  }
}

/** Resolve a stored preference (which may be `"system"`) to a concrete theme id. */
export function resolveTheme(pref: ThemePreference): ThemeId {
  if (pref !== "system" && pref in THEMES) {
    return pref;
  }
  // `matchMedia` is guarded, not assumed. This runs at boot now that the
  // preference decides the theme, and an environment without it would take the
  // whole app down rather than degrade to a default.
  const prefersLight = systemPrefersLight();
  const targetMode: ThemeMode = prefersLight ? "light" : "dark";
  // Find the SYSTEM_FAMILY variant matching prefers-color-scheme.
  for (const meta of Object.values(THEMES)) {
    if (meta.family === SYSTEM_FAMILY && meta.mode === targetMode) {
      return meta.id;
    }
  }
  // Fallback (cannot happen given the registry guarantees, but keeps TS happy).
  return "remstow-dark";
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
  /**
   * Bookmarked notes and folders, in the order the user added them.
   *
   * Per-device, deliberately: a bookmark is about how you get around on THIS
   * machine, the same kind of fact as which folders you left open. Syncing
   * them would need merge semantics for a preference nobody asked to share.
   * Notes are held by id so a rename or a move does not break the bookmark;
   * folders by path, because a folder has no id.
   */
  bookmarks?: Bookmark[];
  /**
   * Open-note tabs, by note id, in the order shown. Per-device for the same
   * reason as bookmarks: it is about how you work on this machine.
   */
  openTabs?: string[];
  /**
   * Minutes without interaction before the vault locks itself, or `null` for
   * never. Absent means the app's default.
   *
   * Per-device, like the rest of this file, and deliberately so: the right
   * timeout depends on where the machine is, not on whose vault it is. A
   * laptop in a shared office and a desktop at home want different answers.
   *
   * Only ever applied to a vault with a passphrase door. Rust refuses to set
   * one otherwise, so a stale preference on a keyring vault is inert rather
   * than a lock that cannot be undone.
   */
  idleLockMinutes?: number | null;
};

/** A bookmarked note (by id, so it survives renames) or folder (by path). */
export type Bookmark =
  | { readonly kind: "note"; readonly noteId: string }
  | { readonly kind: "folder"; readonly folderPath: string };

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

/** The app's default idle period, matching `DEFAULT_IDLE_MINUTES` in Rust. */
export const DEFAULT_IDLE_LOCK_MINUTES = 15;

/** The stored idle period, or the default when the user has not chosen one. */
export function getIdleLockMinutes(): number | null {
  const stored = readPrefs().idleLockMinutes;
  return stored === undefined ? DEFAULT_IDLE_LOCK_MINUTES : stored;
}

/** Persist the idle period. `null` means never. */
export function applyIdleLockMinutes(minutes: number | null): void {
  const prefs = readPrefs();
  prefs.idleLockMinutes = minutes;
  writePrefs(prefs);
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

export function getBookmarks(): ReadonlyArray<Bookmark> {
  const stored = readPrefs().bookmarks;
  return Array.isArray(stored) ? stored : [];
}

/** Persist the bookmark list, in order. */
export function applyBookmarks(bookmarks: ReadonlyArray<Bookmark>): void {
  const prefs = readPrefs();
  prefs.bookmarks = [...bookmarks];
  writePrefs(prefs);
}

export function getOpenTabs(): ReadonlyArray<string> {
  const stored = readPrefs().openTabs;
  if (!Array.isArray(stored)) return [];
  // Storage is editable by anything on the page's origin: keep only values
  // shaped like a note id (they go into a link's path), once each, capped.
  const ids = stored.filter((t): t is string => typeof t === "string" && TAB_ID.test(t));
  return [...new Set(ids)].slice(0, MAX_TABS);
}

const TAB_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** Persist the open-note tabs, in order. */
export function applyOpenTabs(tabs: ReadonlyArray<string>): void {
  const prefs = readPrefs();
  prefs.openTabs = [...tabs];
  writePrefs(prefs);
}

/** Stable identity for a bookmark, for comparison and keying. */
export function bookmarkKey(b: Bookmark): string {
  return b.kind === "note" ? `note:${b.noteId}` : `folder:${b.folderPath}`;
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
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return () => {};
  const mql = window.matchMedia("(prefers-color-scheme: light)");
  const handler = () => {
    if (getThemePreference() === "system") {
      document.documentElement.dataset.theme = resolveTheme("system");
    }
  };
  mql.addEventListener("change", handler);
  return () => mql.removeEventListener("change", handler);
}
