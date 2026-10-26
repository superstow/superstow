import { createSignal, Show } from "solid-js";
import { Card } from "@/components/primitives/Card";
import { Select } from "@/components/primitives/Select";
import { applyIdleLockMinutes, getIdleLockMinutes } from "@/lib/theme";

/**
 * Settings → Locking.
 *
 * The period is a per-browser preference (see `UiPrefs`). The tab keeps the
 * timer itself (see `WebLockWatcher`) and reads the stored preference on every
 * check, so saving it is the whole write.
 */
const CHOICES: ReadonlyArray<{ readonly minutes: number | null; readonly label: string }> = [
  { minutes: 5, label: "After 5 minutes" },
  { minutes: 15, label: "After 15 minutes" },
  { minutes: 30, label: "After 30 minutes" },
  { minutes: 60, label: "After 1 hour" },
  { minutes: null, label: "Never" },
];

/** The stored value as a select value. `null` (never) has no numeric form. */
const toValue = (minutes: number | null): string => (minutes === null ? "never" : String(minutes));
const fromValue = (value: string): number | null => (value === "never" ? null : Number(value));

export function IdleLockCard() {
  const [minutes, setMinutes] = createSignal<number | null>(getIdleLockMinutes());

  function choose(value: string): void {
    const next = fromValue(value);
    applyIdleLockMinutes(next);
    setMinutes(next);
  }

  return (
    <Card elevation="flat" header={<span class="eyebrow-label">Locking</span>}>
      <p class="font-sans text-caption text-fg-tertiary mb-5 max-w-prose">
        Your vault locks itself after a period without interaction, and asks for your passphrase to
        open again. Locking clears the key from memory; your notes stay on the server, encrypted,
        either way. This is a setting for this browser, not for your vault.
      </p>

      {/* Not a <label>: Select is a portalled listbox rather than a native
          control, so there is nothing for a label to bind to. It carries its
          own aria-label, and this text is the visible restatement. */}
      <div class="flex items-center gap-3">
        <span class="font-sans text-ui text-fg-secondary" aria-hidden="true">
          Lock the vault
        </span>
        <Select
          data-testid="idle-lock-period"
          value={toValue(minutes())}
          onChange={choose}
          aria-label="Lock the vault after"
          class="font-mono text-ui"
          options={CHOICES.map((c) => ({ value: toValue(c.minutes), label: c.label }))}
        />
      </div>

      <Show when={minutes() === null}>
        <p class="font-sans text-caption text-fg-tertiary mt-4 max-w-prose">
          The vault stays open until you lock it yourself or close or reload the tab.
        </p>
      </Show>
    </Card>
  );
}
