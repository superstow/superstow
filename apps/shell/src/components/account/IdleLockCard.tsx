import { createSignal, onMount, Show } from "solid-js";
import { Card } from "@/components/primitives/Card";
import { Select } from "@/components/primitives/Select";
import { ApiErrorResponse } from "@/lib/api/errors";
import { setIdleTimeout } from "@/lib/desktop/vault";
import { applyIdleLockMinutes, getIdleLockMinutes } from "@/lib/theme";

/**
 * Settings → Locking.
 *
 * Shown only for a vault with a passphrase, because only there does locking
 * keep anyone out. A vault whose one door is the OS keyring re-opens on the
 * next click with no secret asked; an idle lock on it would interrupt the user
 * without protecting anything, so Rust runs no timer and this card is absent
 * rather than disabled.
 *
 * The period is a per-device preference (see `UiPrefs`), applied to Rust on
 * mount. Rust holds it in memory only, so without re-applying it here a chosen
 * period would quietly revert to the default on the next launch — a setting
 * that forgets is worse than no setting.
 *
 * On the web there is no engine to tell: the tab keeps the timer itself (see
 * `WebLockWatcher`) and reads the stored preference on every check, so saving
 * it is the whole write.
 */
const USE_DESKTOP = import.meta.env.VITE_DESKTOP === "true";
const pushPeriod: (minutes: number | null) => Promise<void> = USE_DESKTOP
  ? setIdleTimeout
  : async () => {};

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
  const [error, setError] = createSignal<string | null>(null);

  /**
   * Writes run one after another, never concurrently.
   *
   * The mount write and a user's first choice can otherwise be in flight at the
   * same time, and whichever reply lands last decides what Rust is holding. On
   * a slow mount that is the *stored* period overwriting the one just chosen —
   * the setting silently reverting a second after it was changed. Sending in
   * order makes the last thing the user asked for the last thing Rust hears.
   */
  let queue: Promise<unknown> = Promise.resolve();
  function enqueue(next: number | null, onDone: (ok: boolean) => void): void {
    queue = queue
      .catch(() => {})
      .then(() => pushPeriod(next))
      .then(
        () => onDone(true),
        (err: unknown) => {
          setError(
            err instanceof ApiErrorResponse ? err.message : "Could not set the locking period.",
          );
          onDone(false);
        },
      );
  }

  // Rust starts every launch on its own default, so the stored choice has to be
  // pushed back to it. Failures are reported rather than swallowed: a user who
  // believes their vault locks after five minutes when it locks after fifteen
  // is wrong about something they chose deliberately.
  onMount(() => enqueue(minutes(), () => {}));

  function choose(value: string): void {
    const next = fromValue(value);
    setError(null);
    enqueue(next, (ok) => {
      if (!ok) return;
      // Persisted only once Rust has accepted it, so the stored preference and
      // the running timer cannot disagree.
      applyIdleLockMinutes(next);
      setMinutes(next);
    });
  }

  return (
    <Card elevation="flat" header={<span class="eyebrow-label">Locking</span>}>
      <p class="font-sans text-caption text-fg-tertiary mb-5 max-w-prose">
        Your vault locks itself after a period without interaction, and asks for your passphrase to
        open again. Locking clears the key from memory; your notes stay{" "}
        {USE_DESKTOP ? "on this machine" : "on the server"}, encrypted, either way. This is a
        setting for this {USE_DESKTOP ? "machine" : "browser"}, not for your vault.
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
          The vault stays open until you lock it yourself or{" "}
          {USE_DESKTOP ? "quit the app" : "close or reload the tab"}.
        </p>
      </Show>

      <Show when={error()}>
        {(msg) => (
          <p role="alert" class="font-sans text-caption text-danger pt-3">
            {msg()}
          </p>
        )}
      </Show>
    </Card>
  );
}
