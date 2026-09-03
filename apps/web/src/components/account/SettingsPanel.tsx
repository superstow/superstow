import { PageHeader } from "@/components/primitives/PageHeader";
import { AccountPanel } from "./AccountPanel";
import { AppearanceCard } from "./AppearanceCard";
import { ExportCard } from "./ExportCard";
import { ImportCard } from "./ImportCard";
import { NoteTypesCard } from "./NoteTypesCard";
import { SharedFoldersCard } from "./SharedFoldersCard";
import { TrustedFoldersCard } from "./TrustedFoldersCard";

/**
 * The single Settings surface — appearance/preferences and account on one
 * scrollable page, reached from the rail's Settings button. Sign out is a
 * separate rail control, not buried here.
 */
export function SettingsPanel() {
  return (
    <div class="mx-auto w-full max-w-3xl px-8 py-12 flex flex-col gap-10">
      <PageHeader
        eyebrow="Settings"
        title="Settings"
        description="Appearance, note types, and your account."
      />

      <section class="flex flex-col gap-4">
        <span class="eyebrow-label">Preferences</span>
        <div class="flex flex-col gap-6">
          <AppearanceCard />
          <NoteTypesCard />
        </div>
      </section>

      {/* Sharing before trust, and in its own section: one decides whether
          agents can see a folder at all, the other only what happens to what
          they propose into it, and the second is refused until the first is
          set. Reading them in the other order invites the assumption that a
          trusted folder is one agents are already working in. */}
      <section class="flex flex-col gap-4">
        <span class="eyebrow-label">Agents</span>
        <div class="flex flex-col gap-6">
          <SharedFoldersCard />
          <TrustedFoldersCard />
        </div>
      </section>

      <section class="flex flex-col gap-4">
        <span class="eyebrow-label">Your notes</span>
        <div class="flex flex-col gap-6">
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
