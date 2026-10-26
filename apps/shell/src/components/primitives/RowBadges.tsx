import { Show } from "solid-js";
import { AccessMark } from "@/components/primitives/AccessMark";
import type { AccessMarkSpec } from "@/lib/folders/access-levels";

/**
 * The access mark at the far end of a row, folder or note. Both row types render
 * it through this one component so they cannot drift into meaning different
 * things by the same mark.
 */
export function RowBadges(props: { mark?: AccessMarkSpec | null }) {
  return (
    <Show when={props.mark}>
      {(m) => (
        <span class="ml-auto pl-3 inline-flex">
          <AccessMark level={m().level} inherited={m().inherited} label={m().label} />
        </span>
      )}
    </Show>
  );
}
