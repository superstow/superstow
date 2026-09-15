import { Show } from "solid-js";
import { Badge } from "@/components/primitives/Badge";
import type { SchemaValidation } from "@/lib/notes/frontmatter-validate";

/**
 * Compact "schema issues (N)" marker shared by the queue card and the review
 * editor. Renders nothing when the proposal is clean (or its schema wasn't
 * computed — e.g. an edit, whose type lives on the target note). Hard issues
 * read danger-toned, soft issues warning-toned.
 */
export function SchemaIssuesChip(props: { schema?: SchemaValidation }) {
  const count = () => props.schema?.issues.length ?? 0;
  return (
    <Show when={props.schema && count() > 0}>
      <Badge
        tone={props.schema?.schema_status === "hard" ? "danger" : "warning"}
        data-testid="schema-issues"
        data-status={props.schema?.schema_status}
        aria-label={`${count()} schema issues (${props.schema?.schema_status})`}
      >
        schema issues ({count()})
      </Badge>
    </Show>
  );
}
