import { createSignal, type JSX, onMount } from "solid-js";
import { Card } from "@/components/primitives/Card";
import { SegmentedControl } from "@/components/primitives/SegmentedControl";
import {
  applyBodyTypeface,
  applyFontScale,
  applyReduceMotion,
  getUiPrefs,
  type UiPrefs,
} from "@/lib/theme";

export function AppearanceCard() {
  const [prefs, setPrefs] = createSignal<UiPrefs>({});

  onMount(() => {
    setPrefs(getUiPrefs());
  });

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
    <Card elevation="flat" header={<span class="eyebrow-label">Appearance</span>}>
      <div class="flex flex-col gap-6">
        <Row label="Motion">
          <SegmentedControl
            ariaLabel="Motion"
            value={prefs().reduceMotion ?? "system"}
            onChange={setReduceMotion}
            options={[
              { value: "system", label: "System" },
              { value: "always", label: "Reduce" },
            ]}
          />
        </Row>

        <Row label="Font size">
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
        </Row>

        <Row label="Reading typeface">
          <SegmentedControl
            ariaLabel="Reading typeface"
            value={prefs().bodyTypeface ?? "serif"}
            onChange={setBodyTypeface}
            options={[
              { value: "serif", label: "Serif" },
              { value: "sans", label: "Sans" },
            ]}
          />
        </Row>
      </div>
    </Card>
  );
}

function Row(props: { label: string; children: JSX.Element }) {
  return (
    <div class="flex items-center justify-between gap-4">
      <span class="font-sans text-ui text-fg-secondary">{props.label}</span>
      {props.children}
    </div>
  );
}
