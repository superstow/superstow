import { Show } from "solid-js";
import { Button } from "@/components/primitives/Button";
import type { SignupController } from "@/lib/signup/state";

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
      "I understand that if I lose either, my data is permanently inaccessible — not even Remstow can recover it.",
  },
];

export function StepAcknowledge(props: Props) {
  const { state, setState, step4CanAdvance } = props.controller;

  function toggle(key: AckKey) {
    setState(key, !state[key]);
  }

  function onOpen() {
    if (!step4CanAdvance()) return;
    props.onComplete();
  }

  return (
    <div class="flex flex-col gap-8">
      <header class="flex flex-col gap-3">
        <h2 class="font-serif text-h2 text-fg">Before we open your vault</h2>
        <p class="text-body text-fg-secondary leading-relaxed">
          Three quick confirmations. There's no recovery email, so this matters.
        </p>
      </header>

      <fieldset class="flex flex-col gap-4 border-0 p-0 m-0" aria-label="Acknowledgements">
        {ACKS.map((ack) => (
          <label class="flex items-start gap-3 cursor-pointer">
            <input
              type="checkbox"
              class="sr-only peer"
              checked={state[ack.key]}
              onChange={() => toggle(ack.key)}
            />
            <span
              aria-hidden="true"
              class="mt-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-sm border border-hairline-1 peer-checked:bg-accent-ink peer-checked:border-accent-ink transition-colors duration-fast ease-remstow"
            >
              <Show when={state[ack.key]}>
                <span class="text-page text-caption leading-none">✓</span>
              </Show>
            </span>
            <span class="font-sans text-body text-fg leading-relaxed">{ack.label}</span>
          </label>
        ))}
      </fieldset>

      <Button
        variant="primary"
        size="lg"
        class="w-full"
        disabled={!step4CanAdvance()}
        onClick={onOpen}
      >
        Open my vault
      </Button>

      <Show when={!step4CanAdvance()}>
        <p class="font-sans text-caption text-fg-tertiary text-center">
          Tick all three to continue.
        </p>
      </Show>
    </div>
  );
}
