import { For } from "solid-js";
import { TTL_CHOICES } from "./pairing-ttl";

type Props = {
  id: string;
  label: string;
  value: number | null;
  onChange: (days: number | null) => void;
};

/**
 * How long a bearer should live.
 *
 * Shared between minting a pairing and rotating one. The two screens ask the
 * same question and must offer the same answers: a lifetime available in one
 * place and not the other would be a difference nobody intended and nobody
 * would notice until a rotation quietly changed the policy.
 *
 * The `null` round-trip through the DOM is why this is a component rather than
 * a copied block — a select's value is always a string, so "never expires" has
 * to survive being spelled `"null"` and read back, in exactly one place.
 */
export function TtlSelect(props: Props) {
  return (
    <div class="flex flex-col gap-2">
      <label for={props.id} class="eyebrow-label">
        {props.label}
      </label>
      <select
        id={props.id}
        class="font-sans text-ui bg-surface-2 text-fg-secondary border border-hairline-2 rounded-sm px-2 py-1.5 focus-ring outline-none"
        value={String(props.value)}
        onChange={(e) => {
          const raw = e.currentTarget.value;
          props.onChange(raw === "null" ? null : Number(raw));
        }}
      >
        <For each={TTL_CHOICES}>
          {(choice) => <option value={String(choice.days)}>{choice.label}</option>}
        </For>
      </select>
    </div>
  );
}
