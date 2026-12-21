import { createSignal } from "solid-js";
import { Button } from "@/components/primitives/Button";
import { useSessionNav } from "@/lib/session-nav";
import { SettingsCard } from "./SettingsCard";

/**
 * Settings, Account: sign out of this browser. Unlike Lock vault, it ends the
 * server session too, so opening Superstow here again needs the account
 * number as well as the passphrase.
 */
export function SignOutCard() {
  const { signOut } = useSessionNav();
  const [busy, setBusy] = createSignal(false);
  return (
    <SettingsCard
      title="Sign out"
      description={
        <>
          Ends this browser's session and locks, in every tab. To open your vault here again you
          need your account number and your passphrase. Your notes stay on the server, encrypted.
        </>
      }
    >
      <div>
        <Button
          variant="secondary"
          size="sm"
          disabled={busy()}
          onClick={() => {
            setBusy(true);
            void signOut();
          }}
        >
          Sign out
        </Button>
      </div>
    </SettingsCard>
  );
}
