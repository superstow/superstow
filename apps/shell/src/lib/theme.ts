/**
 * Theme registry. Adding a theme means:
 *   1. Drop a CSS file at src/styles/themes/<id>.css with the
 *      `[data-theme="<id>"] { ... }` block defining the palette and the
 *      theme-valued roles (tokens-roles.css holds the shared aliases).
 *   2. Import that file from src/app.tsx (alongside the other themes).
 *   3. Add one entry to THEMES below. The pre-paint script in
 *      src/lib/pre-paint.ts is built from these exports, so it follows.
 *
 * Components never reference theme ids. They reference role tokens only.
 */

import type { Lapse } from "@/lib/billing/lapse";
import { MAX_TABS } from "@/lib/notes/open-tabs";

export type ThemeFamily = "superstow" | "nord" | "catppuccin";
export type ThemeMode = "light" | "dark";

export type ThemeMeta = {
  readonly id: ThemeId;
  readonly family: ThemeFamily;
  readonly mode: ThemeMode;
  readonly displayName: string;
};

export type ThemeId = "superstow-light" | "superstow-dark";

/** The set of themes shipped with this build. v1 ships superstow-native only. */
export const THEMES: Record<ThemeId, ThemeMeta> = {
  "superstow-light": {
    id: "superstow-light",
    family: "superstow",
    mode: "light",
    displayName: "Light",
  },
  "superstow-dark": {
    id: "superstow-dark",
    family: "superstow",
    mode: "dark",
    displayName: "Dark",
  },
};

/**
 * The theme `system` resolves to for each OS mode: the superstow family's
 * light and dark variants, until a different family becomes the default.
 */
export const SYSTEM_THEMES: Readonly<Record<ThemeMode, ThemeId>> = {
  light: "superstow-light",
  dark: "superstow-dark",
};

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

/** Calls `run` whenever the page's theme changes: a preference set here or in
 *  another tab, or the OS while the preference follows it. Returns the way to
 *  stop. */
export function onThemeChange(run: () => void): () => void {
  const observer = new MutationObserver(run);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  return () => observer.disconnect();
}

/** Resolve a stored preference (which may be `"system"`) to a concrete theme id. */
export function resolveTheme(pref: ThemePreference): ThemeId {
  if (pref !== "system" && pref in THEMES) {
    return pref;
  }
  // `matchMedia` is guarded, not assumed. This runs at boot now that the
  // preference decides the theme, and an environment without it would take the
  // whole app down rather than degrade to a default.
  return SYSTEM_THEMES[systemPrefersLight() ? "light" : "dark"];
}

/** The localStorage key the UI preferences live under. */
export const UI_PREFS_KEY = "mv-ui";

/** The font scale that leaves `data-font-scale` absent. */
export const DEFAULT_FONT_SCALE = 100;

export type UiPrefs = {
  theme?: ThemePreference;
  reduceMotion?: "system" | "always";
  fontScale?: 90 | 100 | 110;
  /** Reading typeface for the document body. Default `"serif"`. */
  bodyTypeface?: "serif" | "sans";
  /** Note-explorer sidebar collapsed in the workspace shell. */
  sidebarCollapsed?: boolean;
  /** Right-hand info drawer open in the workspace shell. */
  infoPanelOpen?: boolean;
  /**
   * The open folders and bookmarks (`VaultPrefs`) of each account that used
   * this browser, sealed under that account's content key, by its slot (see
   * `prefsSlotFor`): never by account id, which is the sign-in number. They
   * name folders, which are encrypted everywhere else, so this is the one form
   * they may take in storage. Unreadable while locked; kept through sign-out
   * and Forget this device, gone with the account.
   */
  vaultPrefsBySlot?: Record<string, string>;
  /**
   * Each account's open-note tabs, by note id, in the order shown, by slot as
   * above. Per-device: it is about how you work on this machine. Kept and
   * removed with the account's vault prefs.
   */
  openTabsBySlot?: Record<string, string[]>;
  /**
   * Minutes without interaction before the vault locks itself, or `null` for
   * never. Absent means the app's default.
   *
   * Per-device, like the rest of this file, and deliberately so: the right
   * timeout depends on where the machine is, not on whose vault it is. A
   * laptop in a shared office and a desktop at home want different answers.
   */
  idleLockMinutes?: number | null;
  /**
   * Whether the app shows notices of what agents did (a badge and a short
   * list in the top bar). Absent means on. Per-device, like the rest.
   */
  notices?: boolean;
  /**
   * The notices of paid time ending seen in this browser, newest last, so each
   * is shown once. A mark holds only the day the time ends (UTC): the instant
   * would single out the account. Kept through a lock, gone at sign-out.
   */
  lapseNoticesSeen?: string[];
  /**
   * The account this browser's push subscription was turned on for, so an
   * unlock of that account can send it to the server again. One browser has
   * one subscription, so at most one account. Gone at sign-out.
   */
  pushAccount?: string;
  /**
   * The device's two notification switches as last saved here, sent again
   * with its subscription after an unlock: the server may have lost them
   * (this device signed out from elsewhere, its session expired, or a new
   * server key made a new subscription). Gone at sign-out.
   */
  pushSwitches?: PushSwitches;
};

/** Which agent work notifies this device. */
export type PushSwitches = { readonly waiting: boolean; readonly landed: boolean };

/** A bookmarked note (by id, so it survives renames) or folder (by path). */
export type Bookmark =
  | { readonly kind: "note"; readonly noteId: string }
  | { readonly kind: "folder"; readonly folderPath: string };

/** What the explorer remembers. Only ever stored sealed, as `sealedVaultPrefs`. */
type VaultPrefs = {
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
  /** The note last open on this device, by id: where a sign-in goes back to. */
  lastNote?: string;
  /** The announcement last dismissed on this device, by id. */
  dismissedAnnouncement?: string;
  /** The bridge version whose notice was last dismissed on this device. */
  dismissedBridgeUpdate?: string;
};

/** What older builds stored, read once to move or remove it. */
type LegacyPrefs = {
  /** One account's sealed vault prefs, unkeyed. Taken by the account it opens for. */
  sealedVaultPrefs?: string;
  openTabs?: string[];
  /** Keyed by the plain account id, which named every account used here. */
  vaultPrefsByAccount?: unknown;
  openTabsByAccount?: unknown;
};

/** Removed on sight: plain folder names, tabs of unknown account, and maps
 *  that name accounts. */
const DROPPED_ON_SIGHT = [
  "expandedFolders",
  "bookmarks",
  "openTabs",
  "vaultPrefsByAccount",
  "openTabsByAccount",
] as const;

// `typeof` stays inside each `try`: where site data is blocked, even looking at
// `localStorage` throws, and that is what `typeof` does here.
function readPrefs(): UiPrefs {
  try {
    if (typeof localStorage === "undefined") return {};
    const prefs = JSON.parse(localStorage.getItem(UI_PREFS_KEY) || "{}") as UiPrefs &
      VaultPrefs &
      LegacyPrefs;
    // Older builds kept these in plain text. They are removed on sight rather
    // than sealed: the key may not be here for a long time, and until then the
    // folder names (or the account ids) would stay readable. Older builds'
    // unkeyed tabs go too: they could be any account's.
    if (DROPPED_ON_SIGHT.some((name) => name in prefs)) {
      for (const name of DROPPED_ON_SIGHT) delete prefs[name];
      writePrefs(prefs);
    }
    return prefs;
  } catch {
    return {};
  }
}

function writePrefs(prefs: UiPrefs): void {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(UI_PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // Full or blocked. A preference not remembered is no reason to break a click.
  }
}

/** Persist one preference, keeping the rest. */
function setPref<K extends keyof UiPrefs>(key: K, value: UiPrefs[K]): void {
  const prefs = readPrefs();
  prefs[key] = value;
  writePrefs(prefs);
}

/**
 * Reflect a preference on the root element as a `data-*` attribute, for CSS
 * to react to. `undefined` removes it. No-op during SSR.
 */
type RootDataKey = "theme" | "reduceMotion" | "sidebar" | "bodyTypeface" | "fontScale";

function setRootData(key: RootDataKey, value: string | undefined): void {
  if (typeof document === "undefined") return;
  const data = document.documentElement.dataset;
  if (value === undefined) {
    delete data[key];
  } else {
    data[key] = value;
  }
}

/**
 * The sealing half of the vault prefs, handed in by the transport so that this
 * module, which the public site loads, does not pull in the crypto build.
 */
type PrefsSealer = {
  seal(plaintext: string): string | null;
  open(sealed: string): string | null;
  /** Where the open account's entries sit; null while locked. */
  slot(): string | null;
};

let prefsSealer: PrefsSealer | null = null;

export function setPrefsSealer(sealer: PrefsSealer): void {
  prefsSealer = sealer;
}

/** The open account's slot, or null while locked. */
function prefsSlot(): string | null {
  return prefsSealer?.slot() ?? null;
}

/** `slot`'s entry in a by-slot map read from storage, if it is one. */
function entryFor<T>(map: Record<string, T> | undefined, slot: string): T | undefined {
  return map && typeof map === "object" && Object.hasOwn(map, slot) ? map[slot] : undefined;
}

// Nothing is cached: each read opens what is stored, so no plain copy outlives a
// lock, and a change from another tab is seen rather than overwritten.
function readVaultPrefs(): VaultPrefs {
  const slot = prefsSlot();
  if (!slot || !prefsSealer) return {};
  const prefs = readPrefs() as UiPrefs & LegacyPrefs;
  // An older build's unkeyed copy counts as this account's if this key opens it.
  const sealed = entryFor(prefs.vaultPrefsBySlot, slot) ?? prefs.sealedVaultPrefs;
  if (!sealed) return {};
  const plain = prefsSealer.open(sealed);
  if (plain === null) return {};
  try {
    return JSON.parse(plain) as VaultPrefs;
  } catch {
    return {};
  }
}

/** Merge into the open account's sealed prefs. While locked it writes nothing,
 *  and wipes nothing. */
function updateVaultPrefs(change: VaultPrefs): void {
  const slot = prefsSlot();
  const sealed = prefsSealer?.seal(JSON.stringify({ ...readVaultPrefs(), ...change }));
  if (!slot || !sealed) return;
  const prefs = readPrefs() as UiPrefs & LegacyPrefs;
  delete prefs.sealedVaultPrefs;
  prefs.vaultPrefsBySlot = { ...prefs.vaultPrefsBySlot, [slot]: sealed };
  writePrefs(prefs);
}

/** Sign-out: remove what is about the signed-in session. Each account's folders,
 *  bookmarks and tabs stay for its next sign-in; device prefs stay. */
export function forgetSignedInPrefs(): void {
  const prefs = readPrefs();
  delete prefs.lapseNoticesSeen;
  writePrefs(prefs);
}

/** A deleted account: remove the folders, bookmarks and tabs at `slot` (from
 *  `openPrefsSlot`) too. Other accounts' stay. */
export function forgetAccountPrefs(slot: string): void {
  const prefs = readPrefs() as UiPrefs & LegacyPrefs;
  delete prefs.lapseNoticesSeen;
  delete prefs.sealedVaultPrefs;
  if (prefs.vaultPrefsBySlot) delete prefs.vaultPrefsBySlot[slot];
  if (prefs.openTabsBySlot) delete prefs.openTabsBySlot[slot];
  writePrefs(prefs);
}

/** The slot of the account whose prefs are open now, for a caller about to
 *  lock it away. */
export function openPrefsSlot(): string | null {
  return prefsSlot();
}

/** Set the theme preference, persist it, and apply it to the document. */
export function applyTheme(pref: ThemePreference): ThemeId {
  const resolved = resolveTheme(pref);
  setRootData("theme", resolved);
  setPref("theme", pref);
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

/** The idle period in milliseconds, or `null` for never. */
export function getIdleLockMs(): number | null {
  const minutes = getIdleLockMinutes();
  return minutes === null ? null : minutes * 60_000;
}

/** Persist the idle period. `null` means never. */
export function applyIdleLockMinutes(minutes: number | null): void {
  setPref("idleLockMinutes", minutes);
}

/** Whether notices are on; on unless turned off. */
export function getNoticesEnabled(): boolean {
  return readPrefs().notices !== false;
}

/** Persist whether notices are on. */
export function applyNoticesEnabled(on: boolean): void {
  setPref("notices", on);
}

/** How many seen marks are kept: a few renewals' worth. */
const LAPSE_MARKS_MAX = 10;

function readLapseMarks(): ReadonlyArray<string> {
  const stored = readPrefs().lapseNoticesSeen;
  return Array.isArray(stored) ? stored : [];
}

const lapseMark = (lapse: Lapse) =>
  `${lapse.kind} ${new Date(lapse.endsAt).toISOString().slice(0, 10)}`;

/** Whether the notice of this lapse was seen in this browser. */
export function isLapseNoticeSeen(lapse: Lapse): boolean {
  return readLapseMarks().includes(lapseMark(lapse));
}

/** Remember that the notice of this lapse was seen in this browser. */
export function markLapseNoticeSeen(lapse: Lapse): void {
  if (isLapseNoticeSeen(lapse)) return;
  setPref("lapseNoticesSeen", [...readLapseMarks(), lapseMark(lapse)].slice(-LAPSE_MARKS_MAX));
}

/** The account notifications were turned on for in this browser, if any. */
export function getPushAccount(): string | null {
  const stored = readPrefs().pushAccount;
  return typeof stored === "string" ? stored : null;
}

/** Remember the account notifications are on for here, or `null` for none. */
export function applyPushAccount(accountId: string | null): void {
  const prefs = readPrefs();
  if (accountId === null) delete prefs.pushAccount;
  else prefs.pushAccount = accountId;
  writePrefs(prefs);
}

/** The device's notification switches as last saved here, if any. */
export function getPushSwitches(): PushSwitches | null {
  const stored = readPrefs().pushSwitches;
  return stored && typeof stored.waiting === "boolean" && typeof stored.landed === "boolean"
    ? { waiting: stored.waiting, landed: stored.landed }
    : null;
}

/** Remember the device's notification switches, or `null` to forget them. */
export function applyPushSwitches(switches: PushSwitches | null): void {
  const prefs = readPrefs();
  if (switches === null) delete prefs.pushSwitches;
  else prefs.pushSwitches = { waiting: switches.waiting, landed: switches.landed };
  writePrefs(prefs);
}

export function applyReduceMotion(r: "system" | "always"): void {
  setRootData("reduceMotion", r === "always" ? "always" : undefined);
  setPref("reduceMotion", r);
}

/**
 * Persist the sidebar collapse state. Mirrors `applyReduceMotion`: writes the
 * pref and reflects it on `document.documentElement` so CSS could react.
 * The shell renders the explorer hidden, then on a wide screen opens it as it
 * mounts unless this says the person closed it (no pref yet means open).
 */
export function applySidebarCollapsed(collapsed: boolean): void {
  setRootData("sidebar", collapsed ? "collapsed" : undefined);
  setPref("sidebarCollapsed", collapsed);
}

/** Persist the info-drawer open state. */
export function applyInfoPanelOpen(open: boolean): void {
  setPref("infoPanelOpen", open);
}

/** Read the explorer's persisted open-folder set. Empty while locked. */
export function getExpandedFolders(): ReadonlyArray<string> {
  const stored = readVaultPrefs().expandedFolders;
  return Array.isArray(stored) ? stored : [];
}

/** Persist the explorer's open-folder set. */
export function applyExpandedFolders(paths: ReadonlySet<string>): void {
  updateVaultPrefs({ expandedFolders: [...paths] });
}

/** Read the bookmark list. Empty while locked. */
export function getBookmarks(): ReadonlyArray<Bookmark> {
  const stored = readVaultPrefs().bookmarks;
  return Array.isArray(stored) ? stored : [];
}

/** Persist the bookmark list, in order. */
export function applyBookmarks(bookmarks: ReadonlyArray<Bookmark>): void {
  updateVaultPrefs({ bookmarks: [...bookmarks] });
}

/** The open account's tabs. Empty while locked. */
export function getOpenTabs(): ReadonlyArray<string> {
  const slot = prefsSlot();
  if (!slot) return [];
  const stored = entryFor(readPrefs().openTabsBySlot, slot);
  if (!Array.isArray(stored)) return [];
  // Storage is editable by anything on the page's origin: keep only values
  // shaped like a note id (they go into a link's path), once each, capped.
  const ids = stored.filter((t): t is string => typeof t === "string" && TAB_ID.test(t));
  return [...new Set(ids)].slice(0, MAX_TABS);
}

const TAB_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** Persist the open account's tabs, in order. While locked it writes nothing. */
export function applyOpenTabs(tabs: ReadonlyArray<string>): void {
  const slot = prefsSlot();
  if (!slot) return;
  const prefs = readPrefs();
  prefs.openTabsBySlot = { ...prefs.openTabsBySlot, [slot]: [...tabs] };
  writePrefs(prefs);
}

/** The note last open on this device, or null. Null while locked. */
export function getLastNote(): string | null {
  const stored = readVaultPrefs().lastNote;
  return typeof stored === "string" && TAB_ID.test(stored) ? stored : null;
}

/** Remember the note open now. While locked it writes nothing. */
export function applyLastNote(noteId: string): void {
  if (readVaultPrefs().lastNote === noteId) return;
  updateVaultPrefs({ lastNote: noteId });
}

/** The announcement last dismissed here by the open account, by id, or null. */
export function getDismissedAnnouncement(): string | null {
  return readVaultPrefs().dismissedAnnouncement ?? null;
}

/** Remember that the open account dismissed this announcement here. */
export function applyDismissedAnnouncement(id: string): void {
  updateVaultPrefs({ dismissedAnnouncement: id });
}

/** The bridge version whose notice the open account last dismissed here, or null. */
export function getDismissedBridgeUpdate(): string | null {
  return readVaultPrefs().dismissedBridgeUpdate ?? null;
}

/** Remember that the open account dismissed the notice of this bridge version here. */
export function applyDismissedBridgeUpdate(version: string): void {
  updateVaultPrefs({ dismissedBridgeUpdate: version });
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
  setRootData("bodyTypeface", t === "sans" ? "sans" : undefined);
  setPref("bodyTypeface", t);
}

export function applyFontScale(s: 90 | 100 | 110): void {
  setRootData("fontScale", s === DEFAULT_FONT_SCALE ? undefined : String(s));
  setPref("fontScale", s);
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
      setRootData("theme", resolveTheme("system"));
    }
  };
  mql.addEventListener("change", handler);
  return () => mql.removeEventListener("change", handler);
}
