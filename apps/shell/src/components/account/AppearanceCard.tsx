import { createSignal, onMount } from "solid-js";
import { SegmentedControl } from "@/components/primitives/SegmentedControl";
import {
  applyBodyTypeface,
  applyFontScale,
  applyReduceMotion,
  applyTheme,
  getUiPrefs,
  type ThemePreference,
  type UiPrefs,
} from "@/lib/theme";
import { SettingRow, SettingsCard } from "./SettingsCard";

export function AppearanceCard() {
  const [prefs, setPrefs] = createSignal<UiPrefs>({});

  onMount(() => {
    setPrefs(getUiPrefs());
  });

  function setTheme(v: ThemePreference) {
    applyTheme(v);
    setPrefs((p) => ({ ...p, theme: v }));
  }

  function setReduceMotion(v: "system" | "always") {
    applyReduceMotion(v);
    setPrefs((p) => ({ ...p, reduceMotion: v }));
  }

  function setFontScale(v: 90 | 100 | 110) {
    applyFontScale(v);
    setPrefs((p) => ({ ...p, fontScale: v }));
  }

  function setBodyTypeface(v: "serif" | "sans") {
    applyBodyTypeface(v);
    setPrefs((p) => ({ ...p, bodyTypeface: v }));
  }

  return (
    <SettingsCard title="Appearance">
      <div class="flex flex-col">
        {/* The light theme shipped as a real ramp built from the brand slate,
            not an inversion, so it is worth offering. System follows the OS and
            flips live. */}
        <SettingRow label="Theme">
          <SegmentedControl
            ariaLabel="Theme"
            value={prefs().theme ?? "system"}
            onChange={(v) => setTheme(v as ThemePreference)}
            options={[
              { value: "system", label: "System" },
              { value: "superstow-light", label: "Light" },
              { value: "superstow-dark", label: "Dark" },
            ]}
          />
        </SettingRow>

        <SettingRow label="Motion">
          <SegmentedControl
            ariaLabel="Motion"
            value={prefs().reduceMotion ?? "system"}
            onChange={setReduceMotion}
            options={[
              { value: "system", label: "System" },
              { value: "always", label: "Reduce" },
            ]}
          />
        </SettingRow>

        <SettingRow label="Font size">
          <SegmentedControl
            ariaLabel="Font size"
            value={String(prefs().fontScale ?? 100)}
            onChange={(v) => setFontScale(Number(v) as 90 | 100 | 110)}
            options={[
              { value: "90", label: "90%" },
              { value: "100", label: "100%" },
              { value: "110", label: "110%" },
            ]}
          />
        </SettingRow>

        <SettingRow label="Reading typeface">
          <SegmentedControl
            ariaLabel="Reading typeface"
            value={prefs().bodyTypeface ?? "serif"}
            onChange={setBodyTypeface}
            options={[
              { value: "serif", label: "Serif" },
              { value: "sans", label: "Sans" },
            ]}
          />
        </SettingRow>
      </div>
    </SettingsCard>
  );
}
