import { For } from "solid-js";
import { Select } from "@/components/primitives/Select";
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
      <Select
        id={props.id}
        value={String(props.value)}
        onChange={(raw) => props.onChange(raw === "null" ? null : Number(raw))}
        class="font-sans text-ui"
      >
        <For each={TTL_CHOICES}>
          {(choice) => <option value={String(choice.days)}>{choice.label}</option>}
        </For>
      </Select>
    </div>
  );
}
