import { createSignal, createUniqueId, type JSX, Show } from "solid-js";
import { SegmentedControl, type SegmentedOption } from "@/components/primitives/SegmentedControl";
import { errorText } from "@/lib/api/errors";
import { createRuleSettingResource, refreshFolderSettings } from "@/lib/folders/settings-store";
import { SettingRow } from "./SettingsCard";

/**
 * One setting kept in the rules document, as a row of choices with what it does
 * under it. The choice just made shows while it is written, then the stored one;
 * neither shows while the stored one cannot be read, since a guess could show
 * the opposite of what agents are held to.
 */
export function RuleSettingChoice<T extends string>(props: {
  readonly label: string;
  readonly options: ReadonlyArray<SegmentedOption<T>>;
  readonly read: () => Promise<T>;
  readonly write: (value: T) => Promise<void>;
  /** What it does: the control's description. */
  readonly help: JSX.Element;
  /** Anything more to say about the value as stored. */
  readonly notice?: (stored: T | null) => JSX.Element;
}) {
  // The resource reads once per card; `read` is fixed for the card's life.
  const { resource: stored, saved } = createRuleSettingResource(() => props.read());
  const [choosing, setChoosing] = createSignal<T | null>(null);
  const [error, setError] = createSignal<string | null>(null);
  const value = (): T | null => choosing() ?? (stored.error ? null : (stored.latest ?? null));
  const unreadable = () => choosing() === null && !!stored.error;
  async function choose(next: T) {
    if (next === value()) return;
    setError(null);
    setChoosing(() => next);
    try {
      await props.write(next);
      // Shown as saved now, not as the read the refresh starts finds it later.
      saved(next);
      refreshFolderSettings();
    } catch (err) {
      setError(errorText(err, "That did not save. Try again."));
    } finally {
      setChoosing(null);
    }
  }
  const helpId = createUniqueId();

  return (
    <div class="flex flex-col gap-1.5">
      <SettingRow label={props.label}>
        <SegmentedControl
          ariaLabel={props.label}
          ariaDescribedBy={helpId}
          value={value()}
          onChange={(v) => void choose(v)}
          options={props.options}
          size="sm"
        />
      </SettingRow>
      <p id={helpId} class="m-0 font-sans text-caption text-fg-tertiary">
        {props.help}
      </p>
      {props.notice?.(unreadable() ? null : value())}
      <Show when={unreadable()}>
        <p role="alert" class="m-0 font-sans text-caption text-danger">
          Superstow could not read this setting, so neither choice is shown.
        </p>
      </Show>
      <Show when={error()}>
        {(why) => (
          <p role="alert" class="m-0 font-sans text-caption text-danger">
            {why()}
          </p>
        )}
      </Show>
    </div>
  );
}
