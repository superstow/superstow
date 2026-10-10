import { useLocation } from "@solidjs/router";
import { createEffect, type JSX, on, onCleanup, Show } from "solid-js";
import { PageHeader } from "@/components/primitives/PageHeader";
import { vaultHasPassphrase } from "@/lib/desktop/vault";
import { revealHash } from "@/lib/ui/reveal-hash";
import { AccountPanel } from "./AccountPanel";
import { AgentAccessCard } from "./AgentAccessCard";
import { AppearanceCard } from "./AppearanceCard";
import { BridgesCard } from "./BridgesCard";
import { ExportCard } from "./ExportCard";
import { IdleLockCard } from "./IdleLockCard";
import { ImportCard } from "./ImportCard";
import { McpClientsList } from "./McpClientsList";
import { NotesFolderCard } from "./NotesFolderCard";
import { PlanCard } from "./PlanCard";

/**
 * Whether this build keeps notes in a directory the user can open.
 *
 * A module-scope constant from a literal so the bundler folds the branch and
 * drops the card from the web build, rather than shipping a component that
 * would only ever throw. A `<Show>` would not do it: its children are built
 * either way.
 */
const HAS_A_NOTES_FOLDER = import.meta.env.VITE_DESKTOP === "true";

/** How agents reach this build: the desktop hosts MCP itself (pairings); the
 *  web app through a bridge the user runs. Folded the same way. */
const AGENTS_BY_PAIRING = import.meta.env.VITE_DESKTOP === "true";

/** A web account always has a passphrase, so it can always be locked. */
const IS_WEB = import.meta.env.VITE_DESKTOP !== "true";

/**
 * The single Settings surface — appearance/preferences and account on one
 * scrollable page, reached from the rail's Settings button. Locking the vault
 * is a separate rail control, not buried here.
 */
export function SettingsPanel() {
  // Links into a section (/settings#plan, #agents, #notes) land on it, even
  // though most of the page loads after it opens.
  const location = useLocation();
  createEffect(
    on(
      () => location.hash,
      (hash) => {
        if (hash) onCleanup(revealHash(hash));
      },
    ),
  );

  return (
    <div class="mx-auto w-full max-w-3xl px-6 sm:px-8 py-12 flex flex-col gap-10">
      <PageHeader
        eyebrow="Settings"
        title="Settings"
        description="Appearance, agents, and your account."
      />

      <SettingsSection id="preferences" label="Preferences">
        <div class="flex flex-col gap-6">
          <AppearanceCard />
          {/* Only for a vault with a passphrase. On a keyring vault the next
              click re-opens it with no secret asked, so a locking period would
              be an interruption dressed as a protection. A web account always
              has one. */}
          <Show when={IS_WEB || vaultHasPassphrase()}>
            <IdleLockCard />
          </Show>
        </div>
      </SettingsSection>

      {/* Agents: what they may do (one level per folder or note), and how
          they connect. */}
      <SettingsSection id="agents" label="Agents">
        <div class="flex flex-col gap-6">
          <AgentAccessCard />
          {AGENTS_BY_PAIRING ? <McpClientsList /> : <BridgesCard />}
        </div>
      </SettingsSection>

      <SettingsSection id="notes" label="Your notes">
        <div class="flex flex-col gap-6">
          {/* The folder first: it is the answer to "where are my notes", and
              every other card in this section is about moving them in and out
              of it. Desktop only, folded out of the web bundle entirely --
              a browser has no folder to point at. */}
          {HAS_A_NOTES_FOLDER ? <NotesFolderCard /> : null}
          <ImportCard />
          <ExportCard />
        </div>
      </SettingsSection>

      {/* The hosted plan is a web thing; the desktop has no server to pay. */}
      {AGENTS_BY_PAIRING ? null : (
        <SettingsSection id="plan-section" label="Plan">
          <PlanCard />
        </SettingsSection>
      )}

      <SettingsSection id="account" label="Account">
        <AccountPanel />
      </SettingsSection>
    </div>
  );
}

/** One titled group on the Settings page. The id is the anchor other pages
 *  link to (e.g. /settings#agents). */
function SettingsSection(props: {
  readonly id: string;
  readonly label: string;
  readonly children: JSX.Element;
}) {
  return (
    <section
      id={props.id}
      aria-labelledby={`${props.id}-label`}
      class="flex flex-col gap-4 scroll-mt-6"
    >
      <h2 id={`${props.id}-label`} class="eyebrow-label m-0 font-normal">
        {props.label}
      </h2>
      {props.children}
    </section>
  );
}
