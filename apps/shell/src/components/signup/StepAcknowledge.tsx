import { For, Show } from "solid-js";
import { AuthSubmit } from "@/components/auth/AuthSubmit";
import type { SignupController } from "@/lib/signup/state";
import { StepHeader } from "./StepHeader";

type Props = {
  controller: SignupController;
  onComplete: () => void;
};

type AckKey = "ackSaved" | "ackRemember" | "ackUnderstand";
const ACKS: ReadonlyArray<{ key: AckKey; label: string }> = [
  { key: "ackSaved", label: "I have saved my account number somewhere I can find later." },
  { key: "ackRemember", label: "I will remember (or save) my passphrase." },
  {
    key: "ackUnderstand",
    label:
      "I understand that if I lose either, my data is permanently inaccessible — not even Superstow can recover it.",
  },
];

export function StepAcknowledge(props: Props) {
  const { state, setState, step4CanAdvance } = props.controller;

  function toggle(key: AckKey) {
    setState(key, !state[key]);
  }

  function onOpen(e: Event) {
    e.preventDefault();
    if (!step4CanAdvance()) return;
    props.onComplete();
  }

  return (
    <form
      class="flex flex-col gap-7"
      onSubmit={onOpen}
      noValidate
      aria-label="Before we open your vault"
    >
      <StepHeader title="Before we open your vault">
        Three quick confirmations. There's no recovery email, so this matters.
      </StepHeader>

      <fieldset class="flex flex-col gap-3.5 border-0 p-0 m-0" aria-label="Acknowledgements">
        <For each={ACKS}>
          {(ack) => (
            <label class="flex items-start gap-3 cursor-pointer">
              <input
                type="checkbox"
                class="sr-only peer"
                checked={state[ack.key]}
                onChange={() => toggle(ack.key)}
              />
              <span
                aria-hidden="true"
                class="mt-px inline-flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-sm border border-hairline-1 peer-checked:bg-accent peer-checked:border-accent peer-focus-visible:outline peer-focus-visible:outline-2 peer-focus-visible:outline-accent-ink peer-focus-visible:outline-offset-2 transition-colors duration-fast ease-superstow"
              >
                <Show when={state[ack.key]}>
                  <span class="i-iconoir-check icon-xs text-on-accent" />
                </Show>
              </span>
              <span class="font-sans text-[13px] text-fg leading-relaxed">{ack.label}</span>
            </label>
          )}
        </For>
      </fieldset>

      <div class="flex flex-col gap-2.5">
        <AuthSubmit disabled={!step4CanAdvance()}>Open my vault</AuthSubmit>
        <Show when={!step4CanAdvance()}>
          <p class="font-sans text-caption text-fg-tertiary text-center m-0">
            Tick all three to continue.
          </p>
        </Show>
      </div>
    </form>
  );
}
