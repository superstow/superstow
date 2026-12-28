import { useNavigate } from "@solidjs/router";
import { createSignal, Show } from "solid-js";
import { Button } from "@/components/primitives/Button";
import { Input } from "@/components/primitives/Input";
import { ApiErrorResponse } from "@/lib/api/errors";
import { SITE_HOME } from "@/lib/routes";
import { endSession } from "@/lib/session";
import { expectSessionEnd } from "@/lib/session/doubt";
import { forgetAccountPrefs, openPrefsSlot } from "@/lib/theme";
import { transport } from "@/lib/transport";
import { SettingField, SettingMessage, SettingsCard } from "./SettingsCard";

/** What the person types to confirm, so a slip cannot erase an account. */
const CONFIRM_WORD = "delete";

/**
 * Settings → Account → Delete account. Erases the account and everything in
 * it, at once, after proving the passphrase. There is no undo and no copy
 * kept: the export card is the way to keep anything.
 */
export function DeleteAccountCard() {
  const navigate = useNavigate();
  const [passphrase, setPassphrase] = createSignal("");
  const [typed, setTyped] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const ready = () => passphrase().length > 0 && typed().trim().toLowerCase() === CONFIRM_WORD;

  async function erase(e: Event) {
    e.preventDefault();
    if (!ready()) return;
    setBusy(true);
    setError(null);
    const answered = expectSessionEnd();
    try {
      // Read before the delete locks it away.
      const prefsSlot = openPrefsSlot();
      await transport.deleteAccount(passphrase());
      endSession();
      if (prefsSlot) forgetAccountPrefs(prefsSlot);
      navigate(SITE_HOME, { replace: true });
    } catch (err) {
      setError(
        err instanceof ApiErrorResponse && err.code === "not_authenticated"
          ? "That passphrase didn't match."
          : err instanceof ApiErrorResponse && err.code === "rate_limited"
            ? "Too many attempts. Wait a few minutes and try again."
            : err instanceof ApiErrorResponse
              ? "Couldn't delete the account. Nothing was removed."
              : // No answer: the server may or may not have finished.
                "No answer from the server. Reload: if you are signed out, the account is gone; if not, try again.",
      );
      setBusy(false);
    } finally {
      answered();
    }
  }

  return (
    <SettingsCard
      title="Delete account"
      description={
        <>
          This erases your account and everything in it: notes, folders, history, bridges and
          payment records. It happens at once and cannot be undone. Export your notes first if you
          want to keep them. Paid time left is not refunded automatically.
        </>
      }
    >
      <form class="flex flex-col gap-4" onSubmit={erase}>
        <SettingField for="delete-passphrase" label="Your passphrase">
          <Input
            id="delete-passphrase"
            type="password"
            autocomplete="current-password"
            value={passphrase()}
            onInput={(e) => setPassphrase(e.currentTarget.value)}
          />
        </SettingField>
        <SettingField
          for="delete-confirm"
          label={
            <>
              Type <span class="font-mono text-fg">{CONFIRM_WORD}</span> to confirm
            </>
          }
        >
          <Input
            id="delete-confirm"
            value={typed()}
            onInput={(e) => setTyped(e.currentTarget.value)}
            autocomplete="off"
          />
        </SettingField>
        <Show when={error()}>{(m) => <SettingMessage tone="error">{m()}</SettingMessage>}</Show>
        <div>
          <Button type="submit" variant="danger" size="sm" disabled={!ready() || busy()}>
            {busy() ? "Deleting…" : "Delete account"}
          </Button>
        </div>
      </form>
    </SettingsCard>
  );
}
