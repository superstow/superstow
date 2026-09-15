import { createMemo, createSignal, For, type JSX, Show } from "solid-js";
import {
  FormInput,
  FormRow,
  FormSelect,
  type FormSelectOption,
} from "@/components/primitives/FormRow";
import { type FrontmatterValue, isSystemNoteType, type NoteMetadata } from "@/lib/api/types";
import { noteDisplayName } from "@/lib/notes/display-name";
import {
  ANY_REF,
  coerceFieldValue,
  displayFieldValue,
  type FrontmatterField,
} from "@/lib/notes/schemas";
import { RefPickerDialog } from "./RefPickerDialog";

/** Resolve the selectable options for a `ref` field's target type (e.g. the
 *  list of project notes as {value: note_id, label: name}). */
export type RefOptionsResolver = (
  refType: string,
) => ReadonlyArray<{ value: string; label: string }>;

/** Build a ref-options resolver over a notes list: for a target type, the live
 *  (non-deleted) notes of that type as {value: note_id, label: display name}.
 *  `ANY_REF` resolves to every content note (system types excluded). */
export function buildRefOptions(notes: ReadonlyArray<NoteMetadata>): RefOptionsResolver {
  return (refType) =>
    notes
      .filter(
        (n) =>
          n.deleted_at === null &&
          (refType === ANY_REF ? !isSystemNoteType(n.type) : n.type === refType),
      )
      .map((n) => ({ value: n.note_id, label: noteDisplayName(n) }));
}

/** Inline issue/warning to render under a field row. The caller decides tone
 *  and testid so drafting (advisory amber) and review (severity-coloured) can
 *  share the row without coupling their presentation. */
export type FieldRowIssue = {
  readonly message: string;
  readonly tone: "danger" | "warning";
  readonly testId: string;
};

/**
 * A labelled schema field (label + control) with an optional inline issue
 * beneath it. Shared by the drafting right-pane and the review frontmatter rail.
 */
export function SchemaFieldRow(props: {
  field: FrontmatterField;
  value: FrontmatterValue | undefined;
  required?: boolean;
  onChange: (v: FrontmatterValue) => void;
  issue?: FieldRowIssue;
  refOptions?: RefOptionsResolver;
}): JSX.Element {
  return (
    <>
      <FormRow label={props.field.label} required={props.required}>
        <FieldControl
          field={props.field}
          value={props.value}
          onChange={props.onChange}
          refOptions={props.refOptions}
        />
      </FormRow>
      <Show when={props.issue}>
        {(iss) => (
          <p
            class="px-3 pb-1 -mt-1 font-sans text-caption"
            classList={{
              "text-danger": iss().tone === "danger",
              "text-warning": iss().tone === "warning",
            }}
            data-testid={iss().testId}
          >
            {iss().message}
          </p>
        )}
      </Show>
    </>
  );
}

/**
 * Schema-field input control, dispatching on the field's kind. Shared by the
 * drafting right-pane and the review-editor frontmatter rail so both render and
 * coerce values identically. `enum`/`boolean` render a select; everything else
 * an input typed by `inputTypeFor`. Tags take comma-separated text.
 *
 * `date`/`datetime` deliberately render as plain text inputs, not the native
 * `type="date"` control: the desktop webview (WebKitGTK) has no calendar
 * picker and its segmented field neither accepts typing nor reflects an
 * invalid stored value (it is sanitised to empty — the reviewer couldn't see
 * what was wrong). A text field shows the raw value, edits identically on
 * every engine, and lets the validator's hard issue message carry the format
 * contract.
 */
export function FieldControl(props: {
  field: FrontmatterField;
  value: FrontmatterValue | undefined;
  onChange: (v: FrontmatterValue) => void;
  refOptions?: RefOptionsResolver;
}): JSX.Element {
  const display = () => displayFieldValue(props.value);
  // A multi-ref (e.g. `related`) renders a chip multi-select rather than the
  // single-value select/input dispatch.
  const isMultiRef = () => props.field.kind === "ref" && props.field.multi === true;
  const isSelect = () =>
    props.field.kind === "enum" || props.field.kind === "boolean" || props.field.kind === "ref";

  // Options for the select kinds. `ref` resolves real notes of its target type
  // (id → name), with a leading "unfiled" empty choice.
  const selectOptions = (): ReadonlyArray<FormSelectOption> => {
    if (props.field.kind === "boolean") return ["", "true", "false"];
    if (props.field.kind === "ref") {
      const refs =
        props.field.refType && props.refOptions ? props.refOptions(props.field.refType) : [];
      // If the stored value isn't among the options (target deleted, or notes
      // not yet loaded), surface it as a foreign option rather than letting the
      // native <select> snap to the first entry and silently clobber the id.
      const current = typeof props.value === "string" ? props.value : "";
      const foreign =
        current !== "" && !refs.some((o) => o.value === current)
          ? [{ value: current, label: `${current} (unavailable)` }]
          : [];
      return [{ value: "", label: "— unfiled —" }, ...foreign, ...refs];
    }
    return ["", ...(props.field.options ?? [])];
  };

  return (
    <Show when={!isMultiRef()} fallback={<MultiRefControl {...props} />}>
      <Show
        when={isSelect()}
        fallback={
          <FormInput
            bare
            type={inputTypeFor(props.field.kind)}
            mono={props.field.kind === "date" || props.field.kind === "datetime"}
            value={display()}
            placeholder={placeholderFor(props.field)}
            onInput={(e) => props.onChange(coerceFieldValue(props.field, e.currentTarget.value))}
            data-testid={`field-${props.field.key}`}
          />
        }
      >
        <FormSelect
          bare
          value={display()}
          options={selectOptions()}
          onChange={(v) => props.onChange(coerceFieldValue(props.field, v))}
          data-testid={`field-${props.field.key}`}
        />
      </Show>
    </Show>
  );
}

/**
 * Multi-ref control: a chip list of selected note ids plus a search picker over
 * the unselected targets. The value is a string array of note ids. Foreign ids
 * (target deleted, or not yet loaded) render as "(unavailable)" chips rather
 * than being silently dropped, mirroring the single-ref foreign-option guard.
 *
 * The picker is a searchable dialog rather than a dropdown. `related` targets
 * ANY note, so the list is the whole vault: a dropdown means scrolling
 * hundreds of entries to find one you already know the name of. Typing is the
 * only practical way in once a vault is real.
 */
function MultiRefControl(props: {
  field: FrontmatterField;
  value: FrontmatterValue | undefined;
  onChange: (v: FrontmatterValue) => void;
  refOptions?: RefOptionsResolver;
}): JSX.Element {
  const selected = (): ReadonlyArray<string> =>
    Array.isArray(props.value) ? props.value.map(String) : [];

  const options = createMemo<ReadonlyArray<{ value: string; label: string }>>(() =>
    props.field.refType && props.refOptions ? props.refOptions(props.field.refType) : [],
  );
  // id → label map for O(1) chip resolution (the ANY_REF target is the full
  // note list, so the per-chip linear scans would otherwise be O(chips×notes)).
  const labels = createMemo(() => new Map(options().map((o) => [o.value, o.label])));

  const labelFor = (id: string): string => labels().get(id) ?? id;
  const isKnown = (id: string): boolean => labels().has(id);

  const [picking, setPicking] = createSignal(false);

  const addOptions = (): ReadonlyArray<{ value: string; label: string }> => {
    const chosen = new Set(selected());
    return options().filter((o) => !chosen.has(o.value));
  };

  const add = (id: string) => {
    if (id === "" || selected().includes(id)) return;
    props.onChange([...selected(), id]);
  };
  const remove = (id: string) => {
    props.onChange(selected().filter((v) => v !== id));
  };

  return (
    <div class="flex flex-col gap-[6px]" data-testid={`field-${props.field.key}`}>
      <Show when={selected().length > 0}>
        {/* Bounded and scrollable: a note with many refs would otherwise push
            the rest of the rail off the bottom of the drawer. Roughly ten rows
            of chips, after which this scrolls rather than the drawer. */}
        <div
          class="flex flex-wrap gap-1 max-h-[232px] overflow-y-auto"
          data-testid={`field-${props.field.key}-chips`}
        >
          <For each={selected()}>
            {(id) => (
              <span
                class="inline-flex items-center gap-[5px] py-[2px] pl-[7px] pr-[4px] bg-surface border border-hairline-2 font-mono text-[11px]"
                classList={{ "text-fg-secondary": isKnown(id), "text-warning": !isKnown(id) }}
                data-testid={`field-${props.field.key}-chip`}
              >
                {isKnown(id) ? labelFor(id) : `${id} (unavailable)`}
                <button
                  type="button"
                  class="i-iconoir-xmark w-[11px] h-[11px] text-fg-tertiary cursor-pointer hover:text-fg focus-ring"
                  aria-label={`Remove ${labelFor(id)}`}
                  onClick={() => remove(id)}
                />
              </span>
            )}
          </For>
        </div>
      </Show>
      <button
        type="button"
        class="w-full text-left bg-surface text-fg-secondary hover:text-fg font-mono text-[12px] h-[30px] px-2 border-0 border-b border-hairline-3 hover:border-hairline-1 cursor-pointer outline-none focus-ring flex items-center gap-1.5"
        onClick={() => setPicking(true)}
        data-testid={`field-${props.field.key}-add`}
      >
        <span aria-hidden="true" class="i-iconoir-plus w-[11px] h-[11px]" />
        add…
      </button>
      <Show when={picking()}>
        <RefPickerDialog
          label={props.field.label}
          options={addOptions()}
          onPick={(id) => {
            add(id);
            setPicking(false);
          }}
          onClose={() => setPicking(false)}
        />
      </Show>
    </div>
  );
}

export function inputTypeFor(kind: FrontmatterField["kind"]): string {
  switch (kind) {
    // Native date/datetime controls are unusable in the desktop webview (no
    // picker; segmented input that rejects typing and hides invalid values) —
    // they ride the text path with a format placeholder instead.
    case "date":
    case "datetime":
      return "text";
    case "integer":
      return "number";
    default:
      return "text";
  }
}

/** Input placeholder for a field: the format contract for date kinds, the
 *  schema's own placeholder for text, the tags convention otherwise. */
function placeholderFor(field: FrontmatterField): string {
  switch (field.kind) {
    case "date":
      return "YYYY-MM-DD";
    case "datetime":
      return "YYYY-MM-DDTHH:MM";
    case "tags":
      return "comma, separated";
    default:
      return field.placeholder ?? "";
  }
}
