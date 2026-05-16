import { createSignal, Show } from "solid-js";
import { Button } from "@/components/primitives/Button";
import { downloadRecoveryCard } from "@/lib/recovery-card";
import type { SignupController } from "@/lib/signup/state";

type Props = {
  controller: SignupController;
};

export function StepAccountNumber(props: Props) {
  const { state, markCopied, markDownloaded, step2CanAdvance, goTo } = props.controller;
  const [copyFlashed, setCopyFlashed] = createSignal(false);
  const [downloadFlashed, setDownloadFlashed] = createSignal(false);

  async function onCopy() {
    if (!state.accountNumber) return;
    try {
      await navigator.clipboard.writeText(state.accountNumber);
      markCopied();
      setCopyFlashed(true);
      setTimeout(() => setCopyFlashed(false), 1500);
    } catch {
      // Clipboard API can fail in untrusted contexts; the user still has
      // the visible account number to manually copy.
    }
  }

  function onDownload() {
    if (!state.accountNumber) return;
    // Flip the state flag first — if the browser-side download dispatch
    // fails (jsdom, sandboxed iframe, ad blocker), the user still sees
    // the visible account number to copy and Continue still unlocks.
    markDownloaded();
    setDownloadFlashed(true);
    setTimeout(() => setDownloadFlashed(false), 1500);
    try {
      downloadRecoveryCard(state.accountNumber);
    } catch {
      // best-effort
    }
  }

  return (
    <div class="flex flex-col gap-8">
      <header class="flex flex-col gap-3">
        <h2 class="font-serif text-h2 text-fg">Receive your account number</h2>
        <p class="text-body text-fg-secondary leading-relaxed">
          This is the only time the account number is shown. Save it now — Continue is gated on Copy
          or Download.
        </p>
      </header>

      <div class="border border-hairline-2 rounded-md bg-accent-soft/10 px-6 py-5 flex flex-col items-center gap-2">
        <span class="font-sans text-caption text-fg-tertiary">Your account number</span>
        <code class="font-mono text-h3 text-fg tracking-wide select-all">
          {state.accountNumber}
        </code>
      </div>

      <p class="text-body text-fg-secondary leading-relaxed">
        This is the only copy of your account number. You'll need it every time you sign in.
        mondview cannot send it to you again.
      </p>

      <div class="flex flex-col sm:flex-row gap-3">
        <Button variant="secondary" size="md" class="flex-1" onClick={onCopy}>
          {copyFlashed() ? "Copied ✓" : "Copy account number"}
        </Button>
        <Button variant="secondary" size="md" class="flex-1" onClick={onDownload}>
          {downloadFlashed() ? "Downloaded ✓" : "Download recovery card"}
        </Button>
      </div>

      <Button
        variant="primary"
        size="lg"
        class="w-full"
        disabled={!step2CanAdvance()}
        onClick={() => goTo("verify")}
      >
        I've saved my account number — Continue
      </Button>

      <Show when={!step2CanAdvance()}>
        <p class="font-sans text-caption text-fg-tertiary text-center">
          Save your account number first.
        </p>
      </Show>

      <button
        type="button"
        class="font-sans text-caption text-fg-tertiary hover:text-fg-secondary cursor-pointer self-start"
        onClick={() => goTo("passphrase")}
      >
        ← Back
      </button>
    </div>
  );
}
