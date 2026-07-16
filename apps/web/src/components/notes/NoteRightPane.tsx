import { useNavigate } from "@solidjs/router";
import { createEffect, createMemo, createResource, createSignal, For, Show } from "solid-js";
import {
  buildRefOptions,
  type FieldRowIssue,
  SchemaFieldRow,
} from "@/components/notes/frontmatter-fields";
import { FormDisclosure } from "@/components/primitives/FormDisclosure";
import { FormInput, FormRow, FormSelect } from "@/components/primitives/FormRow";
import { RightPane } from "@/components/primitives/RightPane";
import {
  type AgentProvenance,
  type Frontmatter,
  type FrontmatterValue,
  isSystemNoteType,
} from "@/lib/api/types";
import { shortSessionId } from "@/lib/format/id";
import { groupBackrefs, referencedBy } from "@/lib/notes/backrefs";
import { noteDisplayName } from "@/lib/notes/display-name";
import { type SchemaIssue, validateNote } from "@/lib/notes/frontmatter-validate";
import { createTypeRegistry } from "@/lib/notes/registry";
import {
  applyTypeChange,
  type FrontmatterField,
  type FrontmatterSchema,
  readLegacy,
} from "@/lib/notes/schemas";
import { transport } from "@/lib/transport";

type Props = {
  type: string;
  frontmatter: Frontmatter;
  /** The current note's id, for the reverse-lookup ("Referenced by") panel. */
  noteId?: string;
  /** Agent origin, when the note was created from an accepted proposal. */
  origin?: AgentProvenance;
  /** Persist a field edit or a type switch. */
  onChange: (next: { type: string; frontmatter: Frontmatter }) => void;
  /** Collapse the pane (the toolbar's show-details button reopens it). */
  onClose: () => void;
};

function fieldHasValue(v: FrontmatterValue | undefined): boolean {
  if (v === null || v === undefined) return false;
  if (Array.isArray(v)) return v.length > 0;
  return String(v).length > 0;
}

/**
 * Right-pane frontmatter form. The `type` discriminator and the schema's
 * required fields are always visible; optional fields collapse under an
 * "N optional fields" disclosure that auto-expands when any of them already
 * carries a value, then stays under the user's control.
 *
 * The active schema is resolved from the runtime type registry, so the form
 * renders user-defined types as readily as the four built-ins. Validation is
 * advisory: warnings surface inline and as a count; saves always proceed.
 *
 * Composer notes have their own pane (ComposerRightPane); system types never
 * appear in the type picker.
 */
export function NoteRightPane(props: Props) {
  const types = createTypeRegistry();

  const schema = (): FrontmatterSchema | null => types.schemaFor(props.type);

  // Resolve the origin pairing's human label. Fetch only when the note has an
  // origin; read `.latest` (never the suspending accessor) per the explorer
  // reactivity rule, since this pane renders under the shell's Suspense.
  const [pairings] = createResource(
    () => (props.origin ? "origin" : null),
    () => transport.pairings.list(),
    { initialValue: [] },
  );
  const originLabel = (): string | null => {
    const o = props.origin;
    if (!o) return null;
    return (
      (pairings.latest ?? []).find((p) => p.pairing_id === o.pairing_id)?.label ?? o.pairing_id
    );
  };

  // The type picker lists every user-facing type. The current type is always
  // included even if it's unknown to the registry (so a note with a deleted
  // custom type can still be re-typed).
  const typeOptions = createMemo<ReadonlyArray<string>>(() => {
    const ids = types.userFacingTypes().map((s) => s.type);
    return ids.includes(props.type) || isSystemNoteType(props.type) ? ids : [props.type, ...ids];
  });

  const requiredFields = createMemo<ReadonlyArray<FrontmatterField>>(
    () => schema()?.fields.filter((f) => f.required) ?? [],
  );
  const optionalFields = createMemo<ReadonlyArray<FrontmatterField>>(
    () => schema()?.fields.filter((f) => !f.required) ?? [],
  );

  // Drafting warnings: the shared validator, scoped to declared-field issues
  // (missing required / wrong type / out-of-enum). Unknown extra fields and
  // empty optionals stay silent here (the former is surfaced by the legacy
  // notice). This widens slightly over the old drafting check, which ignored
  // malformed boolean/tags values — now flagged too. Always non-blocking.
  const warnings = createMemo<ReadonlyArray<SchemaIssue>>(() => {
    if (!schema()) return [];
    return validateNote(props.type, props.frontmatter, types).issues.filter(
      (i) => i.kind === "missing_required" || i.kind === "wrong_type" || i.kind === "out_of_enum",
    );
  });
  const warningFor = (key: string): SchemaIssue | undefined =>
    warnings().find((w) => w.key === key);
  // Ref pickers (e.g. project) resolve over the live notes list.
  const refOptions = createMemo(() => buildRefOptions(types.notes()));
  // Drafting issues are advisory → always amber, never severity-coloured.
  const draftingIssue = (key: string): FieldRowIssue | undefined => {
    const w = warningFor(key);
    return w ? { message: w.message, tone: "warning", testId: `field-warning-${key}` } : undefined;
  };

  const legacyKeys = createMemo<ReadonlyArray<string>>(() =>
    Object.keys(readLegacy(props.frontmatter)),
  );

  // Reverse lookup: notes whose refs point at this one, grouped by field. Pure
  // over the live notes list (plaintext frontmatter the client already holds).
  const navigate = useNavigate();
  const backrefGroups = createMemo(() =>
    props.noteId ? groupBackrefs(referencedBy(props.noteId, types.notes(), types.schemaFor)) : [],
  );

  const optionalHasValue = createMemo(() =>
    optionalFields().some((f) => fieldHasValue(props.frontmatter[f.key])),
  );

  // User-controlled disclosure state, auto-opened the first time any optional
  // field carries a value (e.g. once async metadata loads). The effect only
  // forces it *open*, so a manual collapse sticks until values change again.
  const [optionalOpen, setOptionalOpen] = createSignal(false);
  createEffect(() => {
    if (optionalHasValue()) setOptionalOpen(true);
  });

  function setField(key: string, value: FrontmatterValue) {
    props.onChange({ type: props.type, frontmatter: { ...props.frontmatter, [key]: value } });
  }

  function switchType(next: string) {
    if (next === props.type) return;
    const nextSchema = types.schemaFor(next);
    // Fold fields the new schema doesn't declare into `_legacy` rather than
    // dropping them. An unknown target schema can't compute orphans, so the
    // frontmatter passes through untouched (nothing is ever destroyed).
    const frontmatter = nextSchema
      ? applyTypeChange(props.frontmatter, nextSchema).frontmatter
      : props.frontmatter;
    props.onChange({ type: next, frontmatter });
  }

  return (
    <RightPane label="Frontmatter" onCollapse={props.onClose}>
      {/* ── type discriminator ── */}
      <Show
        when={typeOptions().length > 1}
        fallback={
          <FormRow label="type" locked>
            <FormInput bare mono locked value={props.type} readOnly />
          </FormRow>
        }
      >
        <FormRow label="type" required>
          <FormSelect
            bare
            value={props.type}
            options={[...typeOptions()]}
            onChange={(v) => switchType(v)}
            data-testid="field-type"
          />
        </FormRow>
      </Show>

      {/* ── required fields ── */}
      <For each={requiredFields()}>
        {(field) => (
          <SchemaFieldRow
            field={field}
            value={props.frontmatter[field.key]}
            issue={draftingIssue(field.key)}
            refOptions={refOptions()}
            required
            onChange={(v) => setField(field.key, v)}
          />
        )}
      </For>

      {/* ── optional fields under disclosure ── */}
      <Show when={optionalFields().length > 0}>
        <FormDisclosure
          label={`${optionalFields().length} optional ${optionalFields().length === 1 ? "field" : "fields"}`}
          open={optionalOpen()}
          onToggle={() => setOptionalOpen((o) => !o)}
        >
          <For each={optionalFields()}>
            {(field) => (
              <SchemaFieldRow
                field={field}
                value={props.frontmatter[field.key]}
                issue={draftingIssue(field.key)}
                refOptions={refOptions()}
                onChange={(v) => setField(field.key, v)}
              />
            )}
          </For>
        </FormDisclosure>
      </Show>

      {/* ── legacy fields from a previous type ── */}
      <Show when={legacyKeys().length > 0}>
        <p
          class="px-3 py-2 font-sans text-caption text-warning"
          data-testid="frontmatter-legacy-warning"
        >
          {legacyKeys().length} legacy {legacyKeys().length === 1 ? "field" : "fields"} from a
          previous type: {legacyKeys().join(", ")}.
        </p>
      </Show>

      {/* ── warning summary ── */}
      <Show when={warnings().length > 0}>
        <p
          class="px-3 py-2 font-sans text-caption text-warning"
          aria-live="polite"
          data-testid="frontmatter-warning-count"
        >
          {warnings().length} {warnings().length === 1 ? "warning" : "warnings"}
        </p>
      </Show>

      {/* ── referenced by (reverse lookup) ── */}
      <Show when={backrefGroups().length > 0}>
        <section class="pt-3 mt-1 border-t border-hairline-3" data-testid="referenced-by">
          <p class="px-3 font-mono text-[10.5px] text-fg-tertiary tracking-[0.04em] mb-1.5">
            referenced by
          </p>
          <For each={backrefGroups()}>
            {(group) => (
              <div class="mb-1.5">
                <p class="px-3 font-mono text-[10px] text-fg-tertiary/80">{group.field.label}</p>
                <For each={group.notes}>
                  {(note) => (
                    <button
                      type="button"
                      class="w-full text-left px-3 py-[5px] font-sans text-[12.5px] text-fg-secondary cursor-pointer bg-transparent transition-colors duration-fast ease-mondview hover:text-fg hover:bg-surface focus-ring"
                      onClick={() => navigate(`/notes/${note.note_id}`)}
                      data-testid="referenced-by-row"
                    >
                      {noteDisplayName(note)}
                    </button>
                  )}
                </For>
              </div>
            )}
          </For>
        </section>
      </Show>

      {/* ── origin (read-only agent provenance) ── */}
      <Show when={props.origin}>
        {(origin) => (
          <section class="pt-3 mt-1 border-t border-hairline-3" data-testid="note-origin">
            {/* A definition list ties the "origin" label to its value for
                assistive tech (the value is immutable provenance, not a field). */}
            <dl class="px-3 m-0">
              <dt class="font-mono text-[10.5px] text-fg-tertiary tracking-[0.04em] mb-1.5">
                origin
              </dt>
              <dd class="m-0 font-mono text-[12px] text-fg-secondary">
                from {originLabel()}
                <Show when={origin().model}>{(m) => <span> · {m()}</span>}</Show>
                <Show when={origin().session_id}>
                  {(s) => <span> · {shortSessionId(s())}</span>}
                </Show>
              </dd>
              <Show when={origin().prompt_hint}>
                {(h) => (
                  <dd class="m-0 font-sans text-caption text-fg-tertiary italic mt-0.5">{h()}</dd>
                )}
              </Show>
            </dl>
          </section>
        )}
      </Show>
    </RightPane>
  );
}
