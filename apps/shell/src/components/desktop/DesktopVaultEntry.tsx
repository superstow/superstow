/**
 * The desktop way in.
 *
 * A cold launch usually never renders this: the boot probe opens the vault from
 * the OS keyring before the app mounts. It appears when there is genuinely
 * something to do — a first run on a system with no keyring, a vault whose
 * owner chose a passphrase, or a vault the idle timer locked.
 *
 * That last case is why a keychain vault gets a button rather than either a
 * passphrase field or a silent re-open. Its secret was generated and shown to
 * nobody, so asking for a passphrase strands the user; but re-opening the
 * moment the screen renders would mean the lock never visibly happened, which
 * is worse than not locking at all. Launching the app is a deliberate act and
 * unlocks silently; an idle timeout is not, so it costs one click. The honest
 * claim is that locking clears the key from memory until someone comes back —
 * not that it stops whoever is sitting at an unlocked desktop.
 *
 * Deliberately not `LoginForm`/`UnlockForm`: both drive `transport.auth` and
 * `transport.account`, which are throwing stubs on desktop because there is no
 * server behind them. It reuses the presentational pieces instead.
 */

import { createEffect, createResource, createSignal, Match, Show, Switch } from "solid-js";
import { AuthFrame } from "@/components/auth/AuthFrame";
import { AuthPassphraseRow } from "@/components/auth/AuthPassphraseRow";
import { Button } from "@/components/primitives/Button";
import { ApiErrorResponse } from "@/lib/api/errors";
import {
  isAcceptable,
  ratePassphrase,
  STRENGTH_BAR_COUNT,
  STRENGTH_CHECK_FAILED,
  STRENGTH_LABEL,
  type StrengthLevel,
} from "@/lib/auth/passphrase-strength";
import {
  createLocalVault,
  createVaultWithPassphrase,
  openVaultWithPassphrase,
  probeVaultStatus,
  tryKeychainUnlock,
} from "@/lib/desktop/vault";

type Props = {
  /** Called once the vault is open; the route owns where to go next. */
  onEntered: () => void;
};

/** What this screen is asking for, once the vault has been probed. */
type Mode = "creating" | "set-passphrase" | "resume" | "unlock";

function messageFor(err: unknown, fallback: string): string {
  if (err instanceof ApiErrorResponse) {
    return err.code === "invalid_input" && err.message ? err.message : fallback;
  }
  return fallback;
}

export function DesktopVaultEntry(props: Props) {
  const [status] = createResource(probeVaultStatus);
  const [passphrase, setPassphrase] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  // Set when the frictionless path is refused because there is no keyring, so
  // a first run falls back to asking rather than leaving an unopenable vault.
  const [needsPassphrase, setNeedsPassphrase] = createSignal(false);
  // Set when the keyring cannot open an existing vault, which is what
  // distinguishes a passphrase vault from a locked keychain one. Until we have
  // tried, we do not know which this is.
  const [keyringRefused, setKeyringRefused] = createSignal(false);
  // Setting a passphrase is the one irreversible step in the app: there is no
  // reset, so a typo is a destroyed vault. Confirmation and strength apply only
  // to that path — unlocking an existing vault needs neither.
  const [confirmation, setConfirmation] = createSignal("");
  const [strength, setStrength] = createSignal<StrengthLevel>("too-short");

  const settingPassphrase = (): boolean => mode() === "set-passphrase";
  const mismatch = (): boolean => confirmation().length > 0 && confirmation() !== passphrase();
  const canSubmit = (): boolean => {
    if (busy() || passphrase().length === 0) return false;
    if (!settingPassphrase()) return true;
    return confirmation() === passphrase() && isAcceptable(strength());
  };

  // Scoring is async (the dictionary loads on demand), so replies can land out
  // of order while typing — and the last one to arrive would win, not the last
  // one typed. On a control that gates submission, a stale verdict is the wrong
  // kind of wrong, so a reply is discarded unless it still describes the
  // current value.
  const onPassphrase = (value: string): void => {
    setPassphrase(value);
    if (!settingPassphrase()) return;
    void ratePassphrase(value).then(
      (level) => {
        if (error() === STRENGTH_CHECK_FAILED) setError(null);
        if (passphrase() === value) setStrength(level);
      },
      () => setError(STRENGTH_CHECK_FAILED),
    );
  };

  const mode = (): Mode => {
    if (status()?.hasAccount) return keyringRefused() ? "unlock" : "resume";
    return needsPassphrase() ? "set-passphrase" : "creating";
  };

  /**
   * Re-open a locked vault from the keyring. Falls through to the passphrase
   * form when the keyring has nothing for it — the same screen serves both, and
   * only the attempt can tell them apart.
   */
  const resume = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      if ((await tryKeychainUnlock()) === "automatic") {
        props.onEntered();
        return;
      }
      setKeyringRefused(true);
    } catch (err) {
      setKeyringRefused(true);
      setError(messageFor(err, "Could not open the vault from the keyring."));
    } finally {
      setBusy(false);
    }
  };

  /**
   * A first run with no keyring: try the frictionless path, and fall back to
   * asking only when Rust says it cannot keep the key.
   */
  const createSilently = async (): Promise<void> => {
    setError(null);
    try {
      await createLocalVault();
      props.onEntered();
    } catch (err) {
      setNeedsPassphrase(true);
      // Not an error the user caused — it is why they are being asked.
      if (!(err instanceof ApiErrorResponse && err.code === "invalid_input")) {
        setError(messageFor(err, "Could not create the vault."));
      }
    }
  };

  // A fresh vault takes the silent path the moment the probe resolves; the user
  // is only asked if that path refuses.
  //
  // The guard is a plain flag, not a signal, and deliberately so. Gating on
  // `busy()` inside an effect that also *sets* it is a loop: creation finishes,
  // busy goes false, the effect re-runs, and — since the probe still reports no
  // account — it creates again. Only unmounting stopped it, which navigation
  // happened to do fast enough to hide the bug in the running app.
  let creationStarted = false;
  createEffect(() => {
    if (status()?.hasAccount === false && !creationStarted) {
      creationStarted = true;
      setBusy(true);
      void createSilently().finally(() => setBusy(false));
    }
  });

  const submit = async (event: Event): Promise<void> => {
    event.preventDefault();
    if (!canSubmit()) return;
    setBusy(true);
    setError(null);
    try {
      if (mode() === "unlock") {
        await openVaultWithPassphrase(passphrase());
      } else {
        await createVaultWithPassphrase(passphrase());
      }
      props.onEntered();
    } catch (err) {
      setError(
        messageFor(
          err,
          mode() === "unlock"
            ? "That passphrase does not open this vault."
            : "Could not create the vault.",
        ),
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <AuthFrame homeHref={null}>
      <Show when={status.state === "ready"} fallback={<p class="text-fg-tertiary">opening…</p>}>
        <Switch>
          <Match when={mode() === "creating"}>
            <p class="text-fg-tertiary">preparing your vault…</p>
          </Match>
          <Match when={mode() === "resume"}>
            <h1 class="text-fg mb-2">Your vault is locked</h1>
            <p class="text-fg-tertiary text-sm mb-6">
              Locking cleared the key from memory. Your notes stayed on this machine, encrypted.
            </p>
            {/*
              Said plainly because the word "locked" invites the opposite
              reading. An agent's access comes from the pairing you granted, not
              from your session, so locking your key was never what governed it —
              and a user who believes otherwise is wrong about who can read their
              notes. Revoking is the control that actually applies.
            */}
            <p class="text-fg-tertiary text-sm mb-6" data-testid="agents-keep-access">
              Agents you have paired keep their own access. Revoke them in Settings to cut it.
            </p>
            <Button onClick={() => void resume()} disabled={busy()}>
              {busy() ? "Unlocking…" : "Unlock"}
            </Button>
            <Show when={error()}>
              {(message) => (
                <p role="alert" class="text-warning text-sm mt-3">
                  {message()}
                </p>
              )}
            </Show>
          </Match>
          <Match when={mode() === "set-passphrase" || mode() === "unlock"}>
            <form onSubmit={submit} noValidate aria-label="Open your vault">
              <h1 class="text-fg mb-2">
                {mode() === "unlock" ? "Unlock your vault" : "Set a passphrase"}
              </h1>
              <p class="text-fg-tertiary text-sm mb-6">
                {mode() === "unlock"
                  ? "Your notes are on this machine, encrypted."
                  : "This machine has no keychain, so your vault needs a passphrase."}
              </p>

              {/*
                The moment the user takes sole custody. Stated as its own block
                rather than a subtitle because it is the only irreversible step
                in the app, and a line the eye skips is a vault lost to a typo.
              */}
              <Show when={settingPassphrase()}>
                <p
                  class="text-fg text-sm mb-6 border-l-2 border-warning pl-3"
                  data-testid="no-reset-warning"
                >
                  There is no reset and no recovery. If you lose this passphrase, your notes cannot
                  be opened by anyone, including us.
                </p>
              </Show>

              <AuthPassphraseRow
                id="desktop-passphrase"
                value={passphrase()}
                onValue={onPassphrase}
                invalid={!!error()}
                disabled={busy()}
                submitLabel={mode() === "unlock" ? "Unlock" : "Create vault"}
              />

              <Show when={settingPassphrase()}>
                <div class="mt-3" aria-live="polite">
                  <div class="flex gap-1" aria-hidden="true">
                    {[0, 1, 2, 3].map((i) => (
                      <span
                        class={`h-0.5 flex-1 ${
                          i < STRENGTH_BAR_COUNT[strength()] ? "bg-fg" : "bg-hairline-1"
                        }`}
                      />
                    ))}
                  </div>
                  <p class="text-fg-tertiary text-caption mt-1">
                    {STRENGTH_LABEL[strength()]}
                    {isAcceptable(strength()) ? "" : " — choose something longer or less guessable"}
                  </p>
                </div>

                <label class="block mt-6">
                  <span class="text-fg-tertiary text-sm">Type it again</span>
                  <input
                    type="password"
                    aria-label="Confirm passphrase"
                    autocomplete="new-password"
                    spellcheck={false}
                    value={confirmation()}
                    disabled={busy()}
                    onInput={(e) => setConfirmation(e.currentTarget.value)}
                    class="w-full mt-2 bg-transparent border-0 border-b border-hairline-1 pb-2 text-fg font-sans text-[15px] outline-none focus:border-fg-tertiary disabled:opacity-40"
                  />
                </label>
                <Show when={mismatch()}>
                  <p role="alert" class="text-warning text-sm mt-2">
                    These do not match.
                  </p>
                </Show>
              </Show>
              <Show when={error()}>
                {(message) => (
                  <p role="alert" class="text-warning text-sm mt-3">
                    {message()}
                  </p>
                )}
              </Show>
            </form>
          </Match>
        </Switch>
      </Show>
    </AuthFrame>
  );
}
