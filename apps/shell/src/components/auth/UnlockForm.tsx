import { createEffect, createResource, createSignal, onCleanup, onMount, Show } from "solid-js";
import { AuthPassphraseRow } from "@/components/auth/AuthPassphraseRow";
import { EncryptionCue } from "@/components/auth/EncryptionCue";
import { type LockReason, lockReasonSentence } from "@/lib/auth/lock-reason";
import { loadRememberChoice } from "@/lib/auth/remember";
import { signInWithPassphrase } from "@/lib/auth/sign-in";
import { NO_KEY_WRAP_COPY, unlockErrorCode } from "@/lib/auth/unlock-error";
import { resumeSession } from "@/lib/session";
import { hearOtherTabs } from "@/lib/session/other-tabs";
import { releaseSignedIn, signedInElsewhere } from "@/lib/session/signed-in-tabs";
import { transport } from "@/lib/transport";

type Props = {
  /** Why the vault locked, as `?reason=` said; null or absent when unknown. */
  reason?: LockReason | null;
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
 * The unlock surface: the session is still valid (cookie), but the key is not
 * open: the vault was locked, or a page loaded after the lock time had passed. The account is already known from the live
 * session, so this asks for the passphrase only, re-opens the key, and
 * returns the user to where they were — no account-number re-entry, no full
 * re-login ceremony. Verifies the passphrase by re-running the existing login
 * call. That mints a fresh server session, so the one it replaces is revoked
 * afterwards rather than left valid until it expires (unless another tab
 * sends it as its bearer), and the user's original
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

  // The vault is open or locked in every tab alike: once another tab unlocks
  // this account, this one opens from the key it kept, and once another tab
  // signs out, there is no session left to unlock.
  onMount(() =>
    onCleanup(
      hearOtherTabs((signal) => {
        if (signal.kind === "signed-out") props.onNoSession();
        else if (
          signal.kind === "unlocked" &&
          signal.accountId === acct()?.account_id &&
          !submitting()
        ) {
          void resumeSession({ unlockedElsewhere: true }).then((decision) => {
            if (decision === "resume") props.onUnlocked();
          });
        }
      }),
    ),
  );

  async function onSubmit(e: Event) {
    e.preventDefault();
    const current = acct();
    if (!current || !canSubmit()) return;

    setSubmitting(true);
    setErrorCode(null);
    try {
      // The session the cookie carries now, to revoke once its replacement
      // exists, unless another tab sends it as its bearer. A tab that follows
      // the cookie moves to the new session with it. Best-effort: failing to
      // find it must not block the unlock. A tab on this screen is not using a
      // session, so its own mark (left by a failed attempt, or by a session
      // that ended under it) must not count.
      await releaseSignedIn();
      const previous = await transport.sessions
        .list()
        .then(async (sessions) => {
          const id = sessions.find((s) => s.is_current)?.session_id;
          return id && !(await signedInElsewhere(id)) ? id : undefined;
        })
        .catch(() => undefined);
      await signInWithPassphrase({
        accountId: current.account_id,
        passphrase: passphrase(),
        remember: loadRememberChoice,
        onSession: () => {
          if (previous) void transport.sessions.revoke(previous).catch(() => undefined);
        },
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
          {lockReasonSentence(props.reason ?? null)}
        </p>
      </div>

      <AuthPassphraseRow
        id="unlock-passphrase"
        value={passphrase()}
        onValue={setPassphrase}
        invalid={!!errorCode()}
        disabled={account.loading}
        busy={submitting()}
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
