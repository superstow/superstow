import { createUniqueId, type JSX, Show, splitProps } from "solid-js";
import { BRIDGE_LABEL_MAX, bridgeLabelProblem } from "@/lib/bridges/label";
import { Input } from "./Input";

/**
 * A visible label needs the field's id to point at it; without one, give the
 * field an aria-label. The id, when given, also names the hint and problem.
 */
type BridgeNameFieldLabel =
  | { readonly label: string; readonly id: string }
  | { readonly label?: undefined; readonly id?: string };

type BridgeNameFieldProps = BridgeNameFieldLabel & {
  readonly value: string;
  readonly onValue: (value: string) => void;
  /** Under the field while the name is fine. */
  readonly hint?: string;
  /** Announce a problem as it appears (`role="alert"`), for a field with no visible label. */
  readonly announce?: boolean;
  /** On the field's row, after it, e.g. Save and Cancel. */
  readonly beside?: JSX.Element;
} & Omit<
    JSX.InputHTMLAttributes<HTMLInputElement>,
    "value" | "onInput" | "id" | "maxLength" | "autocomplete" | "aria-describedby" | "aria-invalid"
  >;

/**
 * A bridge's name as a field, for approving one or renaming it: capped in
 * length, and with the line under it saying what is wrong with the name (in
 * place of the hint), which the field is described by.
 */
export function BridgeNameField(props: BridgeNameFieldProps) {
  const [local, rest] = splitProps(props, [
    "value",
    "onValue",
    "id",
    "label",
    "hint",
    "announce",
    "beside",
  ]);
  const base = local.id ?? createUniqueId();
  const problemId = `${base}-problem`;
  const hintId = `${base}-hint`;
  const problem = () => bridgeLabelProblem(local.value);
  const describedBy = () =>
    problem() !== null ? problemId : local.hint !== undefined ? hintId : undefined;

  return (
    <div class="flex flex-col gap-2">
      <Show when={local.label}>
        {(label) => (
          <label for={local.id} class="font-sans text-caption text-fg-tertiary">
            {label()}
          </label>
        )}
      </Show>
      <div class="flex items-center gap-2">
        <Input
          {...rest}
          id={local.id}
          value={local.value}
          onInput={(e) => local.onValue(e.currentTarget.value)}
          maxLength={BRIDGE_LABEL_MAX * 2}
          autocomplete="off"
          invalid={problem() !== null}
          aria-invalid={problem() !== null}
          aria-describedby={describedBy()}
        />
        {local.beside}
      </div>
      <Show
        when={problem()}
        fallback={
          <Show when={local.hint}>
            {(hint) => (
              <span id={hintId} class="font-sans text-caption text-fg-tertiary">
                {hint()}
              </span>
            )}
          </Show>
        }
      >
        {(why) => (
          <span
            id={problemId}
            role={local.announce ? "alert" : undefined}
            class="font-sans text-caption text-danger"
            data-testid="bridge-name-problem"
          >
            {why()}
          </span>
        )}
      </Show>
    </div>
  );
}
