import { For } from "solid-js";
import { Card } from "@/components/primitives/Card";

const NOTE_TYPES = [
  { id: "capture", label: "Capture", description: "Fleeting notes and raw input from agents" },
  {
    id: "decision",
    label: "Decision",
    description: "Architectural and product decisions with status tracking",
  },
  { id: "project", label: "Project", description: "Goal-oriented work with owner and due date" },
  { id: "reference", label: "Reference", description: "Reference material and evergreen notes" },
] as const;

export function NoteTypesCard() {
  return (
    <Card elevation="flat" header={<span class="eyebrow-label">Note types</span>}>
      <ul class="flex flex-col gap-3 list-none pl-0">
        <For each={NOTE_TYPES}>
          {(t) => (
            <li class="flex items-start gap-3">
              <span class="font-mono text-caption text-fg-secondary bg-surface-2 border border-hairline-2 rounded px-1.5 py-0.5 shrink-0 mt-px">
                {t.id}
              </span>
              <span class="font-sans text-ui text-fg-secondary">{t.description}</span>
            </li>
          )}
        </For>
      </ul>
    </Card>
  );
}
