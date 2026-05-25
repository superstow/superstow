import { createMemo, For, Match, Show, Switch } from "solid-js";
import { Card } from "@/components/primitives/Card";
import { Input } from "@/components/primitives/Input";
import type { Frontmatter, FrontmatterValue, NoteType } from "@/lib/api/types";
import {
  coerceFieldValue,
  displayFieldValue,
  type FrontmatterField,
  NOTE_TYPES,
  orphanKeys,
  SCHEMAS,
} from "@/lib/notes/schemas";

type Props = {
  type: NoteType;
  frontmatter: Frontmatter;
  /** Called whenever the user mutates a field or switches type. */
  onChange: (next: { type: NoteType; frontmatter: Frontmatter }) => void;
};

/**
 * Typed frontmatter form rendered above the editor. Field set is driven
 * by the note's type via `SCHEMAS`. Switching the type re-validates:
 * fields not declared by the new schema stay in the record but surface
 * as inline warnings — never auto-pruned (the user owns the data).
 *
 * The `composer` type is not editable here; composer notes have their
 * own surface (Phase 5). The select hides it.
 */
export function FrontmatterForm(props: Props) {
  const isEditable = () => props.type !== "composer";

  function setField(key: string, value: FrontmatterValue) {
    const next = { ...props.frontmatter, [key]: value };
    props.onChange({ type: props.type, frontmatter: next });
  }

  function switchType(nextType: NoteType) {
    if (nextType === props.type) return;
    props.onChange({ type: nextType, frontmatter: props.frontmatter });
  }

  const orphans = createMemo(() => {
    if (!isEditable()) return [];
    return orphanKeys(props.frontmatter, props.type as Exclude<NoteType, "composer">);
  });

  return (
    <Card
      elevation="flat"
      padding="md"
      class="bg-accent-soft/40"
      header={
        <div class="flex items-center justify-between gap-3">
          <span class="eyebrow-label">Frontmatter</span>
          <label class="flex items-center gap-2 font-sans text-caption text-fg-secondary">
            <span class="eyebrow-label">Type</span>
            <select
              value={props.type}
              onChange={(e) => switchType(e.currentTarget.value as NoteType)}
              class="px-2 py-1 font-mono text-caption bg-surface-2 border border-hairline-2 rounded-sm focus-ring outline-none text-fg"
              data-testid="type-select"
            >
              <For each={NOTE_TYPES}>{(t) => <option value={t}>{SCHEMAS[t].label}</option>}</For>
              <Show when={props.type === "composer"}>
                <option value="composer">Composer</option>
              </Show>
            </select>
          </label>
        </div>
      }
    >
      <Show when={isEditable()}>
        <div class="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <For each={SCHEMAS[props.type as Exclude<NoteType, "composer">].fields}>
            {(field) => (
              <FrontmatterFieldRow
                field={field}
                value={props.frontmatter[field.key]}
                onChange={(v) => setField(field.key, v)}
              />
            )}
          </For>
        </div>
      </Show>

      <Show when={orphans().length > 0}>
        <div
          class="flex items-start gap-2 px-3 py-2 mt-4 rounded-sm border border-warning/40 bg-warning-soft"
          data-testid="orphan-warning"
        >
          <span aria-hidden="true" class="i-lucide-triangle-alert icon-md text-warning mt-0.5" />
          <p class="font-sans text-caption text-fg-secondary">
            <span class="text-fg">Fields not in the {props.type} schema:</span>{" "}
            <For each={orphans()}>
              {(k, i) => (
                <>
                  <code class="font-mono">{k}</code>
                  <Show when={i() < orphans().length - 1}>, </Show>
                </>
              )}
            </For>
            . Kept on the note; will become first-class again if you switch the type back.
          </p>
        </div>
      </Show>
    </Card>
  );
}

function FrontmatterFieldRow(props: {
  field: FrontmatterField;
  value: FrontmatterValue | undefined;
  onChange: (v: FrontmatterValue) => void;
}) {
  const display = () => displayFieldValue(props.value);

  return (
    <label class="flex flex-col gap-1.5">
      <span class="eyebrow-label">{props.field.label}</span>
      <Switch>
        <Match when={props.field.kind === "enum"}>
          <select
            value={display()}
            onChange={(e) => props.onChange(coerceFieldValue(props.field, e.currentTarget.value))}
            class="px-2 py-1 font-mono text-ui bg-surface-2 border border-hairline-2 rounded-sm focus-ring outline-none text-fg"
            data-testid={`field-${props.field.key}`}
          >
            <option value="">—</option>
            <For each={props.field.options ?? []}>
              {(opt) => <option value={opt}>{opt}</option>}
            </For>
          </select>
        </Match>
        <Match when={props.field.kind === "date"}>
          <Input
            type="date"
            value={display()}
            onInput={(e) => props.onChange(coerceFieldValue(props.field, e.currentTarget.value))}
            data-testid={`field-${props.field.key}`}
          />
        </Match>
        <Match when={props.field.kind === "tags"}>
          <Input
            type="text"
            value={display()}
            placeholder="comma, separated, tags"
            onInput={(e) => props.onChange(coerceFieldValue(props.field, e.currentTarget.value))}
            data-testid={`field-${props.field.key}`}
          />
        </Match>
        <Match when={props.field.kind === "text"}>
          <Input
            type="text"
            value={display()}
            placeholder={props.field.placeholder}
            onInput={(e) => props.onChange(coerceFieldValue(props.field, e.currentTarget.value))}
            data-testid={`field-${props.field.key}`}
          />
        </Match>
      </Switch>
    </label>
  );
}
