import { createResource, createSignal, Show } from "solid-js";
import { transport } from "@/lib/transport";
import { AccountInfoCard } from "./AccountInfoCard";
import { ChangePassphraseCard } from "./ChangePassphraseCard";
import { DeleteAccountCard } from "./DeleteAccountCard";
import { SessionsList } from "./SessionsList";
import { SettingMessage } from "./SettingsCard";
import { SignOutCard } from "./SignOutCard";

/**
 * The account section — account info, passphrase, and active sessions.
 * Composed into the merged Settings page under its "Account" heading; rendered
 * without its own page header/padding so it slots into a section. How agents
 * connect lives in the "Agents" section, not here — it answers "who can reach
 * the notes", not "whose account is this". Locking the vault lives on the
 * rail; signing out is here, and in the command palette.
 */
export function AccountPanel() {
  const [account] = createResource(() => transport.account.get());
  const [sessionsVersion, setSessionsVersion] = createSignal(0);

  return (
    <div class="flex flex-col gap-4">
      <Show
        when={!account.error && account()}
        fallback={
          account.error ? (
            <SettingMessage tone="error">Couldn't load your account.</SettingMessage>
          ) : (
            <p class="font-sans text-caption text-fg-tertiary">Loading account…</p>
          )
        }
      >
        {(acc) => (
          <>
            <AccountInfoCard account={acc()} />
            <ChangePassphraseCard onChanged={() => setSessionsVersion((v) => v + 1)} />
            <SessionsList version={sessionsVersion()} />
            <SignOutCard />
            <DeleteAccountCard />
          </>
        )}
      </Show>
    </div>
  );
}
