import { For } from "solid-js";
import {
  type ShownStrength,
  STRENGTH_BAR_COUNT,
  STRENGTH_LABEL,
} from "@/lib/auth/passphrase-strength";

type Props = {
  readonly level: ShownStrength;
  /** Referenced by the field's `aria-describedby`. */
  readonly id: string;
};

const BARS = [0, 1, 2, 3] as const;

/** Four bars and a label, announced politely as the level changes. Shared by
 *  signup and change-passphrase so both judge a passphrase the same way. */
export function PassphraseStrengthMeter(props: Props) {
  return (
    <div id={props.id} class="flex items-center gap-3" aria-live="polite">
      <div
        class="flex gap-1"
        role="img"
        aria-label={`Passphrase strength: ${STRENGTH_LABEL[props.level]}`}
      >
        <For each={BARS}>
          {(i) => (
            <span
              class={`block w-8 h-1 rounded-sm ${
                i < STRENGTH_BAR_COUNT[props.level] ? "bg-accent-ink" : "bg-hairline-3"
              }`}
            />
          )}
        </For>
      </div>
      <span class="font-mono text-caption text-fg-tertiary">{STRENGTH_LABEL[props.level]}</span>
    </div>
  );
}
