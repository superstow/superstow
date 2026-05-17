import { Button } from "@/components/primitives/Button";
import { Card } from "@/components/primitives/Card";
import type { EnvelopeErrorCode } from "@/lib/crypto";

type Props = {
  code: EnvelopeErrorCode;
  onRetry: () => void;
};

/**
 * The "could not decrypt this note" surface. Renders when the envelope
 * fails to open — usually because the passphrase-derived key doesn't
 * match what wrote the ciphertext (e.g. passphrase changed on another
 * device), the ciphertext was corrupted, or the envelope's bound AD
 * doesn't match what the server claims about the note.
 *
 * "Report this" and "Skip for now" actions from the spec's mockup are
 * deferred — error-reporting infra doesn't exist yet, and the sidebar
 * "skip" would dismiss-into isn't built. "Try again" alone covers the
 * common case (transient state, refetch resolves it).
 */
export function UnreadableNote(props: Props) {
  return (
    <Card elevation="flat" class="flex items-start gap-4">
      <span aria-hidden="true" class="i-lucide-triangle-alert w-5 h-5 text-danger shrink-0 mt-1" />
      <div class="flex flex-col gap-3 min-w-0">
        <h2 class="font-serif text-h3 text-fg">Could not decrypt this note.</h2>
        <p class="font-sans text-body text-fg-secondary leading-relaxed">
          The encrypted content didn't open with your current passphrase-derived key. This usually
          means one of: your passphrase was changed on another device, the ciphertext was corrupted
          in storage, or the envelope metadata doesn't match what was expected (
          <strong class="text-fg font-medium">AD mismatch</strong>) — which would be worth
          investigating.
        </p>
        <p class="font-mono text-caption text-fg-tertiary">code: crypto.{props.code}</p>
        <div class="flex gap-2 mt-1">
          <Button variant="secondary" size="sm" onClick={props.onRetry}>
            Try again
          </Button>
        </div>
      </div>
    </Card>
  );
}
