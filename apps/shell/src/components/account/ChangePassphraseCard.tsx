import { createSignal, Show } from "solid-js";
import { PassphraseStrengthMeter } from "@/components/auth/PassphraseStrengthMeter";
import { Button } from "@/components/primitives/Button";
import { Input } from "@/components/primitives/Input";
import { createPassphraseRating } from "@/lib/auth/passphrase-rating";
import {
  clearsNewPassphraseBar,
  preloadPassphraseCheck,
  type RatedPassphrase,
  shownStrength,
} from "@/lib/auth/passphrase-strength";
import { unlockErrorCode } from "@/lib/auth/unlock-error";
import { sessionStore } from "@/lib/session";
import { tellOtherTabs } from "@/lib/session/other-tabs";
import { transport } from "@/lib/transport";
import { SettingField, SettingMessage, SettingsCard } from "./SettingsCard";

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
  const [rated, setRated] = createSignal<RatedPassphrase | null>(null);
  const strength = () => shownStrength(next(), rated());
  const [submitting, setSubmitting] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const [done, setDone] = createSignal<string | null>(null);

  const rate = createPassphraseRating({
    current: next,
    onRated: (value, level) => setRated({ value, level }),
    error,
    setError,
  });

  function onNextInput(value: string) {
    setNext(value);
    void rate(value);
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
      // The other tabs' sessions were signed out and the key kept for a reload
      // has gone: they lock, and say why, rather than finding it gone later.
      // Only the tabs on this account: a tab on another is not affected.
      const accountId = sessionStore.accountId();
      tellOtherTabs({ kind: "locked", reason: "passphrase", ...(accountId ? { accountId } : {}) });
      props.onChanged?.();
    } catch (err) {
      setError(errorCopy(unlockErrorCode(err)));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <SettingsCard
      title="Passphrase"
      description={
        <>
          Changing your passphrase keeps every note as it is and signs out your other devices. There
          is no recovery: if you lose the new passphrase, your notes cannot be opened by anyone,
          including us.
        </>
      }
    >
      {/* The strength check loads once someone starts on the form, not with every
          visit to Settings: it carries a large dictionary. */}
      <form
        class="flex flex-col gap-4"
        onSubmit={onSubmit}
        onFocusIn={preloadPassphraseCheck}
        data-testid="change-passphrase"
      >
        <SettingField for="pp-current" label="Current passphrase">
          <Input
            id="pp-current"
            type="password"
            value={current()}
            onInput={(e) => setCurrent(e.currentTarget.value)}
            autocomplete="current-password"
            spellcheck={false}
          />
        </SettingField>

        <SettingField for="pp-new" label="New passphrase">
          <Input
            id="pp-new"
            type="password"
            value={next()}
            onInput={(e) => onNextInput(e.currentTarget.value)}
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
        </SettingField>

        <SettingField for="pp-confirm" label="Confirm new passphrase">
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
        </SettingField>

        <Show when={error()}>{(msg) => <SettingMessage tone="error">{msg()}</SettingMessage>}</Show>
        <Show when={done()}>{(msg) => <SettingMessage tone="status">{msg()}</SettingMessage>}</Show>

        <div>
          <Button type="submit" variant="secondary" size="sm" disabled={!canSubmit()}>
            {submitting() ? "Changing…" : "Change passphrase"}
          </Button>
        </div>
      </form>
    </SettingsCard>
  );
}
