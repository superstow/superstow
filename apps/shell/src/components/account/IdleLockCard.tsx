import { createSignal, Show } from "solid-js";
import { Select } from "@/components/primitives/Select";
import { applyIdleLockMinutes, getIdleLockMinutes } from "@/lib/theme";
import { SettingRow, SettingsCard } from "./SettingsCard";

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
    <SettingsCard
      title="Locking"
      description={
        <>
          Your vault locks itself after a period without interaction in any Superstow tab, and asks
          for your passphrase to open again. Until then your key stays on this device, encrypted, so
          a reload or a new tab opens without asking. Locking or signing out wipes it and closes
          every Superstow tab here, and unlocking one tab opens the others. Once the time passes
          with Superstow not in use, an open Superstow page wipes it soon after, or if none is open,
          the next one to open does. On a shared computer, lock or sign out when you leave. Your
          notes stay on the server, encrypted, either way. This is a setting for this browser, not
          for your vault.
        </>
      }
    >
      {/* Not a <label>: Select is a portalled listbox rather than a native
          control, so there is nothing for a label to bind to. It carries its
          own aria-label, and this text is the visible restatement. */}
      <SettingRow label={<span aria-hidden="true">Lock the vault</span>}>
        <Select
          data-testid="idle-lock-period"
          value={toValue(minutes())}
          onChange={choose}
          aria-label="Lock the vault after"
          class="font-mono text-ui min-w-44"
          options={CHOICES.map((c) => ({ value: toValue(c.minutes), label: c.label }))}
        />
      </SettingRow>

      <Show when={minutes() === null}>
        <p class="m-0 font-sans text-caption text-fg-tertiary">
          The vault stays open, even after a reload or with the browser closed, until you lock it
          yourself. Your key stays on this device, encrypted, until then.
        </p>
      </Show>
    </SettingsCard>
  );
}
