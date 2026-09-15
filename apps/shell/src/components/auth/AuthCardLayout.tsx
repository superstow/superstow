import { type JSX, Show } from "solid-js";
import { Card } from "@/components/primitives/Card";
import { Eyebrow } from "@/components/primitives/Eyebrow";

type Props = {
  /** Optional eyebrow above the card (e.g. "Step 2 of 4"). */
  readonly eyebrow?: JSX.Element;
  /** Max-width preset for the card. */
  readonly width?: "sm" | "md" | "lg";
  readonly children: JSX.Element;
};

const WIDTH_CLASS: Record<NonNullable<Props["width"]>, string> = {
  sm: "max-w-md",
  md: "max-w-xl",
  lg: "max-w-2xl",
};

/**
 * Shared centered-card layout for auth and signup flows. Replaces the
 * five copies of "min-h-screen + flex-center + Card raised" wrappers that
 * had crept across signin / signup / pairing reveal screens.
 */
export function AuthCardLayout(props: Props) {
  const width = () => WIDTH_CLASS[props.width ?? "md"];
  return (
    <main class="min-h-screen flex items-center justify-center px-6 py-12 bg-page">
      <div class={`w-full ${width()} flex flex-col gap-6`}>
        <Show when={props.eyebrow}>
          <Eyebrow>{props.eyebrow}</Eyebrow>
        </Show>
        <Card elevation="raised" padding="lg">
          {props.children}
        </Card>
      </div>
    </main>
  );
}
