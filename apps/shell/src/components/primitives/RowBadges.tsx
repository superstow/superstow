import { Show } from "solid-js";
import { AccessMark } from "@/components/primitives/AccessMark";
import type { AccessMarkSpec } from "@/lib/folders/access-levels";

/**
 * The access mark after a row's name, folder or note. Both row types render
 * it through this one component so they cannot drift into meaning different
 * things by the same mark.
 */
export function RowBadges(props: { mark?: AccessMarkSpec | null }) {
  return (
    <Show when={props.mark}>
      {(m) => <AccessMark level={m().level} inherited={m().inherited} label={m().label} />}
    </Show>
  );
}
