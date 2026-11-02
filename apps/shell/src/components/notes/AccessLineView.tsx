import { Show } from "solid-js";
import { AccessIcon } from "@/components/primitives/AccessIcon";
import { type AccessMarkSpec, levelInfo, TRUSTED_LAPSED } from "@/lib/folders/access-levels";

/**
 * A note's agent access as the meta line under its title shows it: the
 * access icon and a few words ("Shared · from projects"). Nothing for no
 * mark. `NoteAccessLine` works the mark out from the folder settings; the
 * landing page's demo passes one for its sample notes. `lapsed`: paid time has
 * ended, so a trusted note's writes wait for review.
 */
export function AccessLineView(props: {
  readonly mark: AccessMarkSpec | null;
  readonly lapsed?: boolean;
}) {
  return (
    <Show when={props.mark}>
      {(m) => (
        <span
          class="inline-flex items-center gap-1.5"
          title={
            m().level === "trusted" && props.lapsed
              ? TRUSTED_LAPSED
              : levelInfo(m().level).description
          }
          data-testid="note-access"
        >
          <AccessIcon kind="note" level={m().level} inherited={m().inherited} class="icon-sm" />
          {`${levelInfo(m().level).label} · ${m().where}`}
        </span>
      )}
    </Show>
  );
}
