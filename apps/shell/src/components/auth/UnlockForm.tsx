import { createEffect, createResource, createSignal, Show } from "solid-js";
import { AuthPassphraseRow } from "@/components/auth/AuthPassphraseRow";
import { EncryptionCue } from "@/components/auth/EncryptionCue";
import { loadRememberChoice } from "@/lib/auth/remember";
import { NO_KEY_WRAP_COPY, unlockErrorCode } from "@/lib/auth/unlock-error";
import { computePassphraseHash } from "@/lib/crypto";
import { beginSession } from "@/lib/session";
import { releaseSignedIn, signedInElsewhere } from "@/lib/session/signed-in-tabs";
import { transport } from "@/lib/transport";

type Props = {
  /** The key was re-opened and set. The route navigates back to where the user was. */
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
    case "no_key_wrap":
      return NO_KEY_WRAP_COPY;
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
 * session, so this asks for the passphrase only, re-opens the key, and
 * returns the user to where they were — no account-number re-entry, no full
 * re-login ceremony. Verifies the passphrase by re-running the existing login
 * call. That mints a fresh server session, so the one it replaces is revoked
 * afterwards rather than left valid until it expires (unless another tab is
 * signed in to the account and may be using it), and the user's original
 * "stay signed in" choice is carried over rather than defaulting to long.
 */
export function UnlockForm(props: Props) {
  // Probe the session via the cookie. Success → we know the account → show the
  // passphrase field. Failure → there is no session, so this is really a
  // signed-out state; hand off to full sign-in.
  const [account] = createResource(() => transport.account.get());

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
      // The session the cookie carries now, to revoke once its replacement
      // exists, unless another tab signed in to this account may be using it.
      // Best-effort: failing to find it must not block the unlock. A tab on
      // this screen is not using a session, so its own mark (left by a failed
      // attempt, or by a session that ended under it) must not count.
      await releaseSignedIn();
      const previous = await signedInElsewhere(current.account_id)
        .then(async (elsewhere) =>
          elsewhere
            ? undefined
            : (await transport.sessions.list()).find((s) => s.is_current)?.session_id,
        )
        .catch(() => undefined);
      const params = await transport.auth.loginParams(current.account_id);
      const hash = await computePassphraseHash(passphrase(), params.kdf_params);
      const response = await transport.auth.login({
        account_id: current.account_id,
        passphrase_hash: hash,
        remember: loadRememberChoice(),
      });
      beginSession(response.bearer_token, current.account_id);
      if (previous) void transport.sessions.revoke(previous).catch(() => undefined);
      // The transport opens + holds the content key; no key bytes here.
      await transport.unlock({
        passphrase: passphrase(),
        accountId: current.account_id,
        kdfParams: params.kdf_params,
      });
      props.onUnlocked();
    } catch (err) {
      setErrorCode(unlockErrorCode(err));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <form class="flex flex-col gap-7" onSubmit={onSubmit} noValidate aria-label="Unlock">
      <div class="flex flex-col gap-3">
        <div class="flex items-baseline justify-between gap-4">
          <span class="eyebrow-label">Locked</span>
          <Show when={acct()}>
            {(current) => (
              <span class="font-mono text-[12px] text-fg-tertiary tabular-nums">
                {accountSuffix(current().account_id)}
              </span>
            )}
          </Show>
        </div>
        <p class="font-sans text-caption text-fg-tertiary leading-relaxed max-w-[340px]">
          Your key was cleared when the page reloaded — it only lives in this tab's memory. Enter
          your passphrase to unlock.
        </p>
      </div>

      <AuthPassphraseRow
        id="unlock-passphrase"
        value={passphrase()}
        onValue={setPassphrase}
        invalid={!!errorCode()}
        disabled={submitting() || account.loading}
        submitLabel="Unlock"
      />

      <Show when={errorCode()}>
        <p class="font-sans text-caption text-danger" role="alert">
          {errorCopy(errorCode())}
        </p>
      </Show>

      <button
        type="button"
        onClick={() => props.onSignOut()}
        class="self-start font-sans text-[13px] text-fg-tertiary hover:text-fg transition-colors duration-fast ease-superstow bg-transparent border-none cursor-pointer p-0 focus-ring rounded-sm"
      >
        Sign out instead
      </button>

      <EncryptionCue />
    </form>
  );
}
