import { createEffect, createResource, createSignal, Show } from "solid-js";
import { Button } from "@/components/primitives/Button";
import { PassphraseInput } from "@/components/primitives/PassphraseInput";
import { api } from "@/lib/api/client";
import { ApiErrorResponse } from "@/lib/api/errors";
import { computePassphraseHash, deriveContentKey, setContentKey } from "@/lib/crypto";
import { setAccountId, setBearer } from "@/lib/session";

type Props = {
  /** The key was re-derived and set. The route navigates back to where the user was. */
  onUnlocked: () => void;
  /** No valid session (the `GET /account` probe failed) — fall through to full sign-in. */
  onNoSession: () => void;
  /** User chose to sign out from the lock screen. */
  onSignOut: () => void;
};

const WRONG_PASSPHRASE = "That passphrase didn't match. Try again.";
const NETWORK_ERROR = "Couldn't unlock. Check your connection and try again.";

function errorCopy(code: string | null): string {
  switch (code) {
    case "not_authenticated":
    case "not_found":
    case "invalid_input":
      return WRONG_PASSPHRASE;
    default:
      return NETWORK_ERROR;
  }
}

/** Last four characters of the account id, formatted `…XXXX`. */
function accountSuffix(accountId: string): string {
  return `…${accountId.replace(/-/g, "").slice(-4)}`;
}

/**
 * The unlock surface: the session is still valid (cookie), but the memory-only
 * content key was lost on reload. The account is already known from the live
 * session, so this asks for the passphrase only, re-derives the key, and
 * returns the user to where they were — no account-number re-entry, no full
 * re-login ceremony. Verifies the passphrase by re-running the existing login
 * call (which also refreshes the session). See the vault-unlock decision record.
 */
export function UnlockForm(props: Props) {
  // Probe the session via the cookie. Success → we know the account → show the
  // passphrase field. Failure → there is no session, so this is really a
  // signed-out state; hand off to full sign-in.
  const [account] = createResource(() => api.account.get());

  // Reading an errored resource directly re-throws; this accessor returns
  // undefined on error so the render stays calm while the effect below routes
  // the no-session case to full sign-in.
  const acct = () => (account.error ? undefined : account());

  createEffect(() => {
    if (account.error) props.onNoSession();
  });

  const [passphrase, setPassphrase] = createSignal("");
  const [submitting, setSubmitting] = createSignal(false);
  const [errorCode, setErrorCode] = createSignal<string | null>(null);

  const canSubmit = () => !!acct() && !submitting() && passphrase().length > 0;

  async function onSubmit(e: Event) {
    e.preventDefault();
    const current = acct();
    if (!current || !canSubmit()) return;

    setSubmitting(true);
    setErrorCode(null);
    try {
      const params = await api.auth.loginParams(current.account_id);
      const [hash, contentKey] = await Promise.all([
        computePassphraseHash(passphrase(), params.kdf_params),
        deriveContentKey(passphrase(), params.kdf_params),
      ]);
      const response = await api.auth.login({
        account_id: current.account_id,
        passphrase_hash: hash,
      });
      setBearer(response.bearer_token);
      setAccountId(current.account_id);
      setContentKey(contentKey);
      props.onUnlocked();
    } catch (err) {
      setErrorCode(err instanceof ApiErrorResponse ? err.code : "server_error");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <form class="flex flex-col gap-8" onSubmit={onSubmit} noValidate>
      <header class="flex flex-col gap-2">
        <h2 class="font-serif text-h2 text-fg">Locked</h2>
        <p class="text-body text-fg-secondary leading-relaxed">
          You're still signed in, but your encryption key was cleared when the page reloaded — it
          only ever lives in this tab's memory. Enter your passphrase to unlock and keep working.
        </p>
      </header>

      <div class="flex flex-col gap-5">
        <Show when={acct()}>
          {(current) => (
            <div class="flex flex-col gap-2">
              <span class="eyebrow-label">Account</span>
              <span class="font-mono text-ui text-fg-secondary">
                {accountSuffix(current().account_id)}
              </span>
            </div>
          )}
        </Show>

        <div class="flex flex-col gap-2">
          <label for="unlock-passphrase" class="eyebrow-label">
            Passphrase
          </label>
          <PassphraseInput
            id="unlock-passphrase"
            value={passphrase()}
            onValue={setPassphrase}
            autocomplete="current-password"
            disabled={submitting() || account.loading}
          />
        </div>
      </div>

      <Show when={errorCode()}>
        <p class="font-sans text-caption text-danger" role="alert">
          {errorCopy(errorCode())}
        </p>
      </Show>

      <div class="flex flex-col gap-3">
        <Button variant="primary" size="lg" class="w-full" type="submit" disabled={!canSubmit()}>
          {submitting() ? "Unlocking…" : "Unlock"}
        </Button>
        <Button variant="link" type="button" onClick={() => props.onSignOut()}>
          Sign out instead
        </Button>
      </div>
    </form>
  );
}
