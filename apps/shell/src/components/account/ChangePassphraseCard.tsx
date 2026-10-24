import { createSignal, Show } from "solid-js";
import { PassphraseStrengthMeter } from "@/components/auth/PassphraseStrengthMeter";
import { Button } from "@/components/primitives/Button";
import { Card } from "@/components/primitives/Card";
import { Input } from "@/components/primitives/Input";
import {
  clearsNewPassphraseBar,
  ratePassphrase,
  STRENGTH_CHECK_FAILED,
  type StrengthLevel,
} from "@/lib/auth/passphrase-strength";
import { unlockErrorCode } from "@/lib/auth/unlock-error";
import { transport } from "@/lib/transport";

/** Error copy by code. A wrong current passphrase is named plainly here: the
 *  user is signed in, so there is no account to protect from enumeration. */
function errorCopy(code: string): string {
  switch (code) {
    case "not_authenticated":
      return "Your current passphrase didn't match.";
    case "rate_limited":
      return "Too many attempts. Wait a few minutes and try again.";
    default:
      return "Couldn't change your passphrase. Check your connection and try again.";
  }
}

function signedOutCopy(count: number): string {
  if (count === 0) return "Passphrase changed.";
  return `Passphrase changed. ${count} other ${count === 1 ? "session was" : "sessions were"} signed out.`;
}

/**
 * Settings, Account: change the passphrase.
 *
 * The content key does not change, so no note is re-encrypted: the transport
 * wraps the same key under the new passphrase and the server swaps the door,
 * the login hash and its parameters in one step. Every other session is
 * signed out, because each of them was opened with the old passphrase.
 */
type Props = {
  /** Called after a successful change, which signed other sessions out. */
  readonly onChanged?: () => void;
};

export function ChangePassphraseCard(props: Props) {
  const [current, setCurrent] = createSignal("");
  const [next, setNext] = createSignal("");
  const [confirm, setConfirm] = createSignal("");
  // The verdict remembers which value it rated, so a pending rating of a new
  // value can never let the previous value's verdict through at submit.
  const [rated, setRated] = createSignal<{ value: string; level: StrengthLevel }>({
    value: "",
    level: "too-short",
  });
  const strength = (): StrengthLevel => (rated().value === next() ? rated().level : "too-short");
  const [submitting, setSubmitting] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const [done, setDone] = createSignal<string | null>(null);

  async function onNextInput(value: string) {
    setNext(value);
    let level: StrengthLevel;
    try {
      level = await ratePassphrase(value);
    } catch {
      setError(STRENGTH_CHECK_FAILED);
      return;
    }
    if (error() === STRENGTH_CHECK_FAILED) setError(null);
    // A slower verdict for an older value must not overwrite a newer one.
    if (next() === value) setRated({ value, level });
  }

  const mismatch = () => confirm().length > 0 && confirm() !== next();
  const sameAsCurrent = () => next().length > 0 && next() === current();
  const canSubmit = () =>
    !submitting() &&
    current().length > 0 &&
    next() === confirm() &&
    !sameAsCurrent() &&
    clearsNewPassphraseBar(next(), strength());

  async function onSubmit(e: Event) {
    e.preventDefault();
    if (!canSubmit()) return;
    setSubmitting(true);
    setError(null);
    setDone(null);
    try {
      const { revokedSessions } = await transport.changePassphrase({
        current: current(),
        next: next(),
      });
      setCurrent("");
      setNext("");
      setConfirm("");
      setRated({ value: "", level: "too-short" });
      setDone(signedOutCopy(revokedSessions));
      props.onChanged?.();
    } catch (err) {
      setError(errorCopy(unlockErrorCode(err)));
    } finally {
      setSubmitting(false);
    }
  }

  const label = "font-sans text-caption text-fg-secondary";

  return (
    <Card elevation="flat" header={<span class="eyebrow-label">Passphrase</span>}>
      <p class="font-sans text-caption text-fg-tertiary mb-5 max-w-prose">
        Changing your passphrase keeps every note as it is and signs out your other devices. There
        is no recovery: if you lose the new passphrase, your notes cannot be opened by anyone,
        including us.
      </p>

      <form
        class="flex flex-col gap-4 max-w-sm"
        onSubmit={onSubmit}
        data-testid="change-passphrase"
      >
        <div class="flex flex-col gap-2">
          <label for="pp-current" class={label}>
            Current passphrase
          </label>
          <Input
            id="pp-current"
            type="password"
            value={current()}
            onInput={(e) => setCurrent(e.currentTarget.value)}
            autocomplete="current-password"
            spellcheck={false}
          />
        </div>

        <div class="flex flex-col gap-2">
          <label for="pp-new" class={label}>
            New passphrase
          </label>
          <Input
            id="pp-new"
            type="password"
            value={next()}
            onInput={(e) => void onNextInput(e.currentTarget.value)}
            aria-describedby={sameAsCurrent() ? "pp-new-meter pp-new-same" : "pp-new-meter"}
            aria-invalid={sameAsCurrent()}
            autocomplete="new-password"
            spellcheck={false}
          />
          <PassphraseStrengthMeter id="pp-new-meter" level={strength()} />
          <Show when={sameAsCurrent()}>
            <span id="pp-new-same" class="font-sans text-caption text-danger">
              The new passphrase is the same as the current one.
            </span>
          </Show>
        </div>

        <div class="flex flex-col gap-2">
          <label for="pp-confirm" class={label}>
            Confirm new passphrase
          </label>
          <Input
            id="pp-confirm"
            type="password"
            value={confirm()}
            onInput={(e) => setConfirm(e.currentTarget.value)}
            invalid={mismatch()}
            aria-describedby={mismatch() ? "pp-confirm-mismatch" : undefined}
            aria-invalid={mismatch()}
            autocomplete="new-password"
            spellcheck={false}
          />
          <Show when={mismatch()}>
            <span id="pp-confirm-mismatch" class="font-sans text-caption text-danger">
              Passphrases don't match.
            </span>
          </Show>
        </div>

        <Show when={error()}>
          {(msg) => (
            <p class="font-sans text-caption text-danger" role="alert">
              {msg()}
            </p>
          )}
        </Show>
        <Show when={done()}>
          {(msg) => (
            <p class="font-sans text-caption text-fg-secondary" role="status">
              {msg()}
            </p>
          )}
        </Show>

        <div>
          <Button type="submit" variant="secondary" size="sm" disabled={!canSubmit()}>
            {submitting() ? "Changing…" : "Change passphrase"}
          </Button>
        </div>
      </form>
    </Card>
  );
}
