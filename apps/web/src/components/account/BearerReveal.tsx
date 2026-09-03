import { createSignal, onCleanup } from "solid-js";
import { Button } from "@/components/primitives/Button";
import { Input } from "@/components/primitives/Input";
import { ModalBody, ModalFooter } from "@/components/primitives/Modal";

type Props = {
  token: string;
  /** Extra line above the token, for a rotation that invalidated an old one. */
  lead?: string;
  onDone: () => void;
};

/**
 * The one moment a bearer token is visible.
 *
 * Shared between minting a pairing and rotating one, because rotation only
 * works if it is as easy as the original — and a second, drifting copy of a
 * screen whose entire job is "you will not see this again" is the wrong thing
 * to have two of.
 *
 * The confirmation gate is not ceremony. The token exists nowhere else the
 * moment this closes, so a stray click on Done costs the user a rotation they
 * then have to repeat.
 */
export function BearerReveal(props: Props) {
  const [copied, setCopied] = createSignal(false);
  const [saved, setSaved] = createSignal(false);
  let copyTimer: ReturnType<typeof setTimeout> | null = null;

  onCleanup(() => {
    if (copyTimer) clearTimeout(copyTimer);
  });

  async function onCopy() {
    try {
      await navigator.clipboard.writeText(props.token);
      setCopied(true);
      if (copyTimer) clearTimeout(copyTimer);
      copyTimer = setTimeout(() => {
        setCopied(false);
        copyTimer = null;
      }, 1500);
    } catch {
      // Best-effort — the value is visible in the field for manual copy.
    }
  }

  return (
    <>
      <ModalBody>
        {props.lead ? <p>{props.lead}</p> : null}
        <p>
          This token is shown <strong>once</strong>. Copy it into the client now — mondview cannot
          display it again.
        </p>
        <div class="flex items-center gap-3">
          <Input
            type="text"
            readonly
            value={props.token}
            class="font-mono text-caption"
            data-testid="bearer-token-field"
          />
          <button
            type="button"
            class="font-sans text-caption text-fg-tertiary hover:text-fg cursor-pointer underline decoration-hairline-1 underline-offset-2 shrink-0"
            onClick={() => void onCopy()}
          >
            {copied() ? "copied ✓" : "copy"}
          </button>
        </div>
        <label for="bearer-reveal-saved" class="flex cursor-pointer items-start gap-3 pt-2">
          <input
            id="bearer-reveal-saved"
            type="checkbox"
            checked={saved()}
            onChange={(e) => setSaved((e.currentTarget as HTMLInputElement).checked)}
            class="mt-1"
          />
          <span class="font-sans text-body text-fg">I've saved this token.</span>
        </label>
      </ModalBody>
      <ModalFooter>
        <Button variant="primary" size="sm" disabled={!saved()} onClick={props.onDone}>
          Done
        </Button>
      </ModalFooter>
    </>
  );
}
