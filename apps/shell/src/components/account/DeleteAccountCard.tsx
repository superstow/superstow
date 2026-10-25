import { useNavigate } from "@solidjs/router";
import { createSignal, Show } from "solid-js";
import { Button } from "@/components/primitives/Button";
import { Card } from "@/components/primitives/Card";
import { Input } from "@/components/primitives/Input";
import { ApiErrorResponse } from "@/lib/api/errors";
import { SITE_HOME } from "@/lib/routes";
import { sessionStore } from "@/lib/session";
import { transport } from "@/lib/transport";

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
    try {
      await transport.deleteAccount(passphrase());
      sessionStore.signOut();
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
    }
  }

  return (
    <Card elevation="flat" header={<span class="eyebrow-label">Delete account</span>}>
      <form class="flex flex-col gap-4 max-w-md" onSubmit={erase}>
        <p class="font-sans text-caption text-fg-secondary m-0">
          This erases your account and everything in it: notes, folders, history, bridges and
          payment records. It happens at once and cannot be undone. Export your notes first if you
          want to keep them. Paid time left is not refunded automatically.
        </p>
        <div class="flex flex-col gap-1.5">
          <label for="delete-passphrase" class="font-sans text-caption text-fg-tertiary">
            Your passphrase
          </label>
          <Input
            id="delete-passphrase"
            type="password"
            autocomplete="current-password"
            value={passphrase()}
            onInput={(e) => setPassphrase(e.currentTarget.value)}
          />
        </div>
        <div class="flex flex-col gap-1.5">
          <label for="delete-confirm" class="font-sans text-caption text-fg-tertiary">
            Type <span class="font-mono text-fg-secondary">{CONFIRM_WORD}</span> to confirm
          </label>
          <Input
            id="delete-confirm"
            value={typed()}
            onInput={(e) => setTyped(e.currentTarget.value)}
            autocomplete="off"
          />
        </div>
        <Show when={error()}>
          {(m) => (
            <p role="alert" class="font-sans text-caption text-danger m-0">
              {m()}
            </p>
          )}
        </Show>
        <div>
          <Button type="submit" variant="danger" disabled={!ready() || busy()}>
            {busy() ? "Deleting…" : "Delete account"}
          </Button>
        </div>
      </form>
    </Card>
  );
}
