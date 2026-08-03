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
    if (busy() || passphrase().length === 0) return;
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
                  : "This machine has no keychain, so your vault needs a passphrase. It cannot be reset — if you lose it, the vault cannot be opened."}
              </p>
              <AuthPassphraseRow
                id="desktop-passphrase"
                value={passphrase()}
                onValue={setPassphrase}
                invalid={!!error()}
                disabled={busy()}
                submitLabel={mode() === "unlock" ? "Unlock" : "Create vault"}
              />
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
