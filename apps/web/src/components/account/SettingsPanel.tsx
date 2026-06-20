import { PageHeader } from "@/components/primitives/PageHeader";
import { AccountPanel } from "./AccountPanel";
import { AppearanceCard } from "./AppearanceCard";
import { ExportCard } from "./ExportCard";
import { FoldersAndProjectsCard } from "./FoldersAndProjectsCard";
import { ImportCard } from "./ImportCard";
import { NoteTypesCard } from "./NoteTypesCard";
import { ProjectMigrationCard } from "./ProjectMigrationCard";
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
          <FoldersAndProjectsCard />
          <TrustedFoldersCard />
          <ProjectMigrationCard />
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
