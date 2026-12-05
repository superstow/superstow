/**
 * The pre-paint script (lib/pre-paint, inlined by entry-server.tsx) sets the
 * stored theme, motion, typeface and font size before the app loads, so the
 * first frame is already right. It is a hand-written copy of what `lib/theme`
 * does once the app runs, and a copy that drifts shows as a flash on every
 * load: the first frame in one look, the app's in another. This runs both on
 * the same stored preferences and the same OS setting, and asks for the same
 * root attributes.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { PRE_PAINT_SCRIPT } from "@/lib/pre-paint";
import {
  applyBodyTypeface,
  applyFontScale,
  applyReduceMotion,
  applyTheme,
  DEFAULT_FONT_SCALE,
  SYSTEM_THEMES,
  THEMES,
  type ThemePreference,
  UI_PREFS_KEY,
  type UiPrefs,
} from "@/lib/theme";

const root = document.documentElement;

function clearRoot(): void {
  for (const key of Object.keys(root.dataset)) delete root.dataset[key];
}

function rootData(): Record<string, string | undefined> {
  return Object.fromEntries(Object.entries(root.dataset));
}

function osPrefersLight(light: boolean): void {
  vi.stubGlobal(
    "matchMedia",
    (query: string) =>
      ({
        matches: light && query === "(prefers-color-scheme: light)",
        media: query,
        addEventListener() {},
        removeEventListener() {},
      }) as unknown as MediaQueryList,
  );
}

/** What the first frame gets: the script run against what is stored. */
function prePaint(prefs: UiPrefs): Record<string, string | undefined> {
  localStorage.setItem(UI_PREFS_KEY, JSON.stringify(prefs));
  clearRoot();
  new Function(PRE_PAINT_SCRIPT)();
  return rootData();
}

/** What the app gets: the same preferences applied the way Settings applies them. */
function runtime(prefs: UiPrefs): Record<string, string | undefined> {
  clearRoot();
  applyTheme(prefs.theme ?? "system");
  applyReduceMotion(prefs.reduceMotion ?? "system");
  applyBodyTypeface(prefs.bodyTypeface ?? "serif");
  applyFontScale(prefs.fontScale ?? DEFAULT_FONT_SCALE);
  return rootData();
}

const CASES: ReadonlyArray<readonly [string, UiPrefs]> = [
  ["nothing stored", {}],
  ["the system theme", { theme: "system" }],
  ...Object.keys(THEMES).map(
    (id) => [`the ${id} theme`, { theme: id as ThemePreference }] as const,
  ),
  ["a theme this build no longer ships", { theme: "retired-theme" as ThemePreference }],
  ["reduced motion", { reduceMotion: "always" }],
  ["motion as the system says", { reduceMotion: "system" }],
  ["the sans typeface", { bodyTypeface: "sans" }],
  ["the serif typeface", { bodyTypeface: "serif" }],
  ["the smaller font size", { fontScale: 90 }],
  ["the default font size", { fontScale: 100 }],
  ["the larger font size", { fontScale: 110 }],
  [
    "everything at once",
    { theme: "superstow-light", reduceMotion: "always", bodyTypeface: "sans", fontScale: 110 },
  ],
];

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.removeItem(UI_PREFS_KEY);
  clearRoot();
});

describe.each([
  ["light", true],
  ["dark", false],
])("with the OS in %s mode", (_mode, light) => {
  it.each(CASES)("the pre-paint script and the app agree on %s", (_name, prefs) => {
    osPrefersLight(light);
    const first = prePaint(prefs);
    expect(first.theme).toBeDefined();
    expect(first).toEqual(runtime(prefs));
  });
});

it("the system theme is a shipped theme of the OS's mode", () => {
  for (const mode of ["light", "dark"] as const) {
    expect(THEMES[SYSTEM_THEMES[mode]]?.mode).toBe(mode);
  }
});
