import { Show } from "solid-js";
import { Card } from "@/components/primitives/Card";
import { PageHeader } from "@/components/primitives/PageHeader";
import { vaultHasPassphrase } from "@/lib/desktop/vault";
import { AccountPanel } from "./AccountPanel";
import { AppearanceCard } from "./AppearanceCard";
import { ExportCard } from "./ExportCard";
import { IdleLockCard } from "./IdleLockCard";
import { ImportCard } from "./ImportCard";
import { McpClientsList } from "./McpClientsList";
import { NotesFolderCard } from "./NotesFolderCard";
import { NoteTypesCard } from "./NoteTypesCard";
import { RelayCard } from "./RelayCard";
import { SharedFoldersCard } from "./SharedFoldersCard";
import { TrustedFoldersCard } from "./TrustedFoldersCard";

/**
 * Whether this build keeps notes in a directory the user can open.
 *
 * A module-scope constant from a literal so the bundler folds the branch and
 * drops the card from the web build, rather than shipping a component that
 * would only ever throw. A `<Show>` would not do it: its children are built
 * either way.
 */
const HAS_A_NOTES_FOLDER = import.meta.env.VITE_DESKTOP === "true";

/** Whether an agent can reach this build. The desktop hosts MCP itself; the
 *  web app's agent path is a user-run bridge that is not built yet. Folded the
 *  same way. */
const HAS_AGENT_PATH = import.meta.env.VITE_DESKTOP === "true";

/** A web account always has a passphrase, so it can always be locked. */
const IS_WEB = import.meta.env.VITE_DESKTOP !== "true";

/**
 * The single Settings surface — appearance/preferences and account on one
 * scrollable page, reached from the rail's Settings button. Locking the vault
 * is a separate rail control, not buried here.
 */
export function SettingsPanel() {
  return (
    <div class="mx-auto w-full max-w-3xl px-8 py-12 flex flex-col gap-10">
      <PageHeader
        eyebrow="Settings"
        title="Settings"
        description={
          HAS_AGENT_PATH
            ? "Appearance, note types, MCP access, and your account."
            : "Appearance, note types, and your account."
        }
      />

      <section class="flex flex-col gap-4">
        <span class="eyebrow-label">Preferences</span>
        <div class="flex flex-col gap-6">
          <AppearanceCard />
          <NoteTypesCard />
          {/* Only for a vault with a passphrase. On a keyring vault the next
              click re-opens it with no secret asked, so a locking period would
              be an interruption dressed as a protection. A web account always
              has one. */}
          <Show when={IS_WEB || vaultHasPassphrase()}>
            <IdleLockCard />
          </Show>
        </div>
      </section>

      {/* Sharing before trust, and in its own section: one decides whether
          agents can see a folder at all, the other only what happens to what
          they propose into it, and the second is refused until the first is
          set. Reading them in the other order invites the assumption that a
          trusted folder is one agents are already working in. */}
      {/* On the web there is no agent path yet (it arrives with the user-run
          bridge), so the section says so instead of offering switches wired
          to nothing. */}
      <section class="flex flex-col gap-4">
        <span class="eyebrow-label">Agents</span>
        {HAS_AGENT_PATH ? (
          <div class="flex flex-col gap-6">
            <SharedFoldersCard />
            <TrustedFoldersCard />
          </div>
        ) : (
          <Card elevation="flat" data-testid="agents-not-yet">
            <p class="font-sans text-caption text-fg-tertiary max-w-prose">
              Agents cannot connect to the web app yet. When they can, you will choose which notes
              they may read, and what they write will wait for you to accept it. Until then, every
              note stays private to you.
            </p>
          </Card>
        )}
      </section>

      {/* Both answers to "who can reach the machine over MCP": the paired
          clients that hold keys today, and the relay that keeps the door
          open when the machine sleeps. One section, so pricing a relay
          never reads as a separate product from pairing a client. */}
      {/* Desktop only. MCP clients here are pairings the local engine mints,
          and the relay is a machine pairing only a desktop build can hold. The
          web app's agent path is a user-run bridge that is not built yet, so
          there is nothing to show here on the web. Folded out of the web
          bundle for the same reason the folder card is. */}
      {HAS_AGENT_PATH ? (
        <section class="flex flex-col gap-4">
          <span class="eyebrow-label">MCP</span>
          <div class="flex flex-col gap-6">
            <McpClientsList />
            <RelayCard />
          </div>
        </section>
      ) : null}

      <section class="flex flex-col gap-4">
        <span class="eyebrow-label">Your notes</span>
        <div class="flex flex-col gap-6">
          {/* The folder first: it is the answer to "where are my notes", and
              every other card in this section is about moving them in and out
              of it. Desktop only, folded out of the web bundle entirely --
              a browser has no folder to point at. */}
          {HAS_A_NOTES_FOLDER ? <NotesFolderCard /> : null}
          <ImportCard />
          <ExportCard />
        </div>
      </section>

      <section class="flex flex-col gap-4">
        <span class="eyebrow-label">Account</span>
        <AccountPanel />
      </section>
    </div>
  );
}
