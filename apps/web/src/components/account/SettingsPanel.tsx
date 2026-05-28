import { PageHeader } from "@/components/primitives/PageHeader";
import { AppearanceCard } from "./AppearanceCard";
import { NoteTypesCard } from "./NoteTypesCard";

export function SettingsPanel() {
  return (
    <div class="mx-auto w-full max-w-3xl px-8 py-12 flex flex-col gap-10">
      <PageHeader
        eyebrow="Settings"
        title="Settings"
        description="Appearance and note type preferences."
      />

      <div class="flex flex-col gap-6">
        <AppearanceCard />
        <NoteTypesCard />
      </div>
    </div>
  );
}
