import { createResource, createSignal, lazy, Show, Suspense } from "solid-js";
import { transport } from "@/lib/transport";
import { AccountInfoCard } from "./AccountInfoCard";
import { SessionsList } from "./SessionsList";

/**
 * The account section — account info, passphrase, and active sessions.
 * Composed into the merged Settings page under its "Account" heading; rendered
 * without its own page header/padding so it slots into a section. Paired MCP
 * clients live in the "MCP" section, not here — they answer "who
 * can reach the machine", not "whose account is this". Locking the vault lives
 * on the rail, not here.
 *
 * Server sessions do not exist on a local vault — there is one process holding
 * one key — so the sessions card is folded out of the desktop build rather than
 * shown empty. A build-time constant, so the branch is eliminated entirely
 * rather than merely skipped.
 */
const SHOW_SERVER_SESSIONS = import.meta.env.VITE_DESKTOP !== "true";

/**
 * Lazy, inside the folded branch, so the desktop bundle carries neither the
 * card nor the browser key-wrap code it pulls in: a static import would keep
 * the crypto wasm alive through its side effects even with the JSX folded.
 * The flag is tested inline, not through `SHOW_SERVER_SESSIONS`: through the
 * constant, the dynamic import survived and the desktop build emitted the
 * wasm (the bundle guard caught it).
 */
const ChangePassphraseCard =
  import.meta.env.VITE_DESKTOP !== "true"
    ? lazy(() =>
        import("./ChangePassphraseCard").then((m) => ({ default: m.ChangePassphraseCard })),
      )
    : () => null;

/** Web only, folded out of the desktop build like the passphrase card. */
const DeleteAccountCard =
  import.meta.env.VITE_DESKTOP !== "true"
    ? lazy(() => import("./DeleteAccountCard").then((m) => ({ default: m.DeleteAccountCard })))
    : () => null;

export function AccountPanel() {
  const [account] = createResource(() => transport.account.get());
  const [sessionsVersion, setSessionsVersion] = createSignal(0);

  return (
    <div class="flex flex-col gap-6">
      <Show
        when={account()}
        fallback={<p class="font-sans text-caption text-fg-tertiary">Loading account…</p>}
      >
        {(acc) => (
          <>
            <AccountInfoCard account={acc()} />
            {/* Its own boundary, so loading the lazy card never blanks the
                settings page around it. */}
            <Suspense>
              <ChangePassphraseCard onChanged={() => setSessionsVersion((v) => v + 1)} />
            </Suspense>
            <Show when={SHOW_SERVER_SESSIONS}>
              <SessionsList version={sessionsVersion()} />
            </Show>
            <Suspense>
              <DeleteAccountCard />
            </Suspense>
          </>
        )}
      </Show>
    </div>
  );
}
