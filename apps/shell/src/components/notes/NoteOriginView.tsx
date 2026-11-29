import { Show } from "solid-js";
import type { AgentProvenance } from "@/lib/api/types";
import { shortSessionId } from "@/lib/format/id";
import type { NoteOrigin } from "@/lib/notes/origin";

/** "from <bridge> · <model> · <session>", each part only once it is known. */
function agentLine(from: string | null, provenance: AgentProvenance): string {
  const sessionId = provenance.session_id;
  return [
    from === null ? null : `from ${from}`,
    provenance.model,
    sessionId ? shortSessionId(sessionId) : null,
  ]
    .filter((part): part is string => !!part)
    .join(" · ");
}

/**
 * Where a note came from, as the frontmatter column shows it: "from <bridge>
 * · <model>" and the agent's one-line prompt hint for an agent's note,
 * otherwise "Imported" or "Superstow". Read-only provenance, not a field.
 * `NoteRightPane` resolves it; the landing page's demo passes a sample one.
 */
export function NoteOriginView(props: { readonly origin: NoteOrigin }) {
  return (
    <section class="pt-3 mt-1 border-t border-hairline-3" data-testid="note-origin">
      {/* A definition list ties the "origin" label to its value for
          assistive tech (the value is immutable provenance, not a field). */}
      <dl class="px-3 m-0">
        <dt class="font-mono text-[10.5px] text-fg-tertiary tracking-[0.04em] mb-1.5">origin</dt>
        <Show
          when={props.origin.kind === "agent" && props.origin}
          fallback={
            <dd class="m-0 font-mono text-[12px] text-fg-secondary">
              {props.origin.kind === "imported" ? "Imported" : "Superstow"}
            </dd>
          }
        >
          {(agent) => (
            <>
              {/* While the bridge's name is looked up, the line leaves "from"
                  out and says it is busy, rather than ending on a lone "from". */}
              <dd
                class="m-0 font-mono text-[12px] text-fg-secondary"
                data-testid="note-origin-line"
                aria-busy={agent().from === null ? "true" : undefined}
              >
                {agentLine(agent().from, agent().provenance)}
              </dd>
              <Show when={agent().provenance.prompt_hint}>
                {(h) => (
                  <dd class="m-0 font-sans text-caption text-fg-tertiary italic mt-0.5">{h()}</dd>
                )}
              </Show>
            </>
          )}
        </Show>
      </dl>
    </section>
  );
}
