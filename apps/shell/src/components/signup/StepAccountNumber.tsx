import { createSignal, Show } from "solid-js";
import { AuthSubmit } from "@/components/auth/AuthSubmit";
import { Button } from "@/components/primitives/Button";
import { downloadRecoveryCard } from "@/lib/recovery-card";
import type { SignupController } from "@/lib/signup/state";
import { StepHeader } from "./StepHeader";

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
    <div class="flex flex-col gap-7">
      <StepHeader title="Save your account number">
        You'll need it, with your passphrase, every time you sign in. This is the only time it's
        shown: Superstow can't send it to you again.
      </StepHeader>

      <div class="flex flex-col gap-2.5">
        <div class="flex flex-col gap-1.5 rounded-md border border-hairline-2 bg-ink-04 px-4 py-3.5">
          <span class="eyebrow-label">Your account number</span>
          <code class="font-mono text-[15px] tracking-[0.06em] text-fg select-all break-all">
            {state.accountNumber}
          </code>
        </div>
        <div class="grid grid-cols-2 gap-2.5">
          <Button variant="secondary" size="md" onClick={onCopy}>
            <span
              aria-hidden="true"
              class={`${copyFlashed() ? "i-iconoir-check" : "i-iconoir-copy"} icon-sm`}
            />
            {copyFlashed() ? "Copied" : "Copy"}
          </Button>
          <Button variant="secondary" size="md" onClick={onDownload}>
            <span
              aria-hidden="true"
              class={`${downloadFlashed() ? "i-iconoir-check" : "i-iconoir-download"} icon-sm`}
            />
            {downloadFlashed() ? "Downloaded" : "Recovery card"}
          </Button>
        </div>
      </div>

      <div class="flex flex-col gap-2.5">
        <AuthSubmit type="button" disabled={!step2CanAdvance()} onClick={() => goTo("verify")}>
          I've saved it
        </AuthSubmit>
        <Show when={!step2CanAdvance()}>
          <p class="font-sans text-caption text-fg-tertiary text-center m-0">
            Copy or download it first.
          </p>
        </Show>
      </div>

      {/* No way back to the passphrase step: the account was created when it
          was submitted, so going back could only mint a second account and
          orphan this one. */}
    </div>
  );
}
