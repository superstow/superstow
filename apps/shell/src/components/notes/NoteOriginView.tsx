import { Show } from "solid-js";
import type { AgentProvenance } from "@/lib/api/types";
import { shortSessionId } from "@/lib/format/id";

/**
 * Where an agent-written note came from, as the frontmatter column shows it:
 * "from <agent> · <model>", and the agent's one-line prompt hint under it.
 * Read-only provenance, not a field. `NoteRightPane` resolves the agent's
 * label; the landing page's demo passes a sample one.
 */
export function NoteOriginView(props: {
  /** The agent's label; null while it is still being looked up. */
  readonly from: string | null;
  readonly origin: AgentProvenance;
}) {
  return (
    <section class="pt-3 mt-1 border-t border-hairline-3" data-testid="note-origin">
      {/* A definition list ties the "origin" label to its value for
          assistive tech (the value is immutable provenance, not a field). */}
      <dl class="px-3 m-0">
        <dt class="font-mono text-[10.5px] text-fg-tertiary tracking-[0.04em] mb-1.5">origin</dt>
        <dd class="m-0 font-mono text-[12px] text-fg-secondary">
          from {props.from}
          <Show when={props.origin.model}>{(m) => <span> · {m()}</span>}</Show>
          <Show when={props.origin.session_id}>{(s) => <span> · {shortSessionId(s())}</span>}</Show>
        </dd>
        <Show when={props.origin.prompt_hint}>
          {(h) => <dd class="m-0 font-sans text-caption text-fg-tertiary italic mt-0.5">{h()}</dd>}
        </Show>
      </dl>
    </section>
  );
}
