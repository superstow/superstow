import { createSignal, onCleanup, onMount } from "solid-js";
import { iconButton } from "@/components/primitives/icon-button";
import { applyTheme, onThemeChange, THEMES, type ThemeId, type ThemeMode } from "@/lib/theme";

/**
 * Light or dark, for the public pages. It sets the same stored preference as
 * Settings, Appearance, so the site and the app always agree; until someone
 * presses it, the theme follows the OS. It shows the theme it switches to.
 */
export function ThemeToggle() {
  const [mode, setMode] = createSignal<ThemeMode>("dark");

  // Follow the page's actual theme, which the OS can also change while the
  // preference is still "system".
  onMount(() => {
    const read = () =>
      setMode(THEMES[document.documentElement.dataset.theme as ThemeId]?.mode ?? "dark");
    read();
    onCleanup(onThemeChange(read));
  });

  const next = (): ThemeMode => (mode() === "dark" ? "light" : "dark");

  return (
    <button
      type="button"
      class={iconButton({ size: "md" })}
      aria-label={`Switch to ${next()} theme`}
      title={`Switch to ${next()} theme`}
      onClick={() => applyTheme(next() === "light" ? "superstow-light" : "superstow-dark")}
    >
      <span
        class={next() === "light" ? "i-iconoir-sun-light icon-md" : "i-iconoir-half-moon icon-md"}
        aria-hidden="true"
      />
    </button>
  );
}
