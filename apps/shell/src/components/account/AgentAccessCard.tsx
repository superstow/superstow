import { createMemo, For, onMount, Show } from "solid-js";
import { AccessIcon } from "@/components/primitives/AccessIcon";
import type { FolderSetting } from "@/lib/api/types";
import { mayMarkTrusted } from "@/lib/billing/plans";
import { useBillingSummary } from "@/lib/billing/use-billing-summary";
import { ACCESS_LEVELS } from "@/lib/folders/access-levels";
import {
  createFolderSettingsStore,
  enableFolderSettingsOnClient,
} from "@/lib/folders/settings-store";
import { rulesFrom } from "@/lib/folders/sharing";
import { SettingsCard } from "./SettingsCard";

/**
 * Settings -> Agent access: what the three levels mean, and where to set them.
 * A level is only ever set in the explorer, and its icons show what each row
 * is at, so this card explains rather than controls.
 */
export function AgentAccessCard() {
  const settings = createFolderSettingsStore().resource;
  const billing = useBillingSummary();
  const trustedAllowed = () => mayMarkTrusted(billing());

  onMount(() => enableFolderSettingsOnClient());

  // `.latest`, not `settings()` — a refetch must not suspend the tree under
  // the root <Suspense> (same guardrail as the notes store). A failed refetch
  // keeps what was held: `.latest` throws on an errored resource.
  const held = createMemo<ReadonlyArray<FolderSetting>>(
    (last) => (settings.error ? last : (settings.latest ?? [])),
    [],
  );
  const hasTrusted = () => rulesFrom(held()).some((r) => r.access === "trusted");

  return (
    <SettingsCard
      title="Agent access"
      description={
        <>
          Everything is private until you choose otherwise. A folder's level covers what is inside
          it, unless something inside has its own.
        </>
      }
    >
      <ul class="flex flex-col gap-1.5 list-none pl-0 m-0 max-w-prose">
        <For each={ACCESS_LEVELS}>
          {(level) => (
            <li class="flex items-baseline gap-2.5 font-sans text-caption text-fg-tertiary">
              <span class="relative top-[-1px] shrink-0">
                <AccessIcon kind="folder" level={level.access} class="icon-sm" />
              </span>
              <span>
                <span class="text-fg-secondary">{level.label}:</span> {level.description}
                <Show when={level.access === "trusted" && !trustedAllowed()}>
                  {" "}
                  Needs paid time.
                </Show>
              </span>
            </li>
          )}
        </For>
      </ul>

      <Show when={!trustedAllowed() && hasTrusted()}>
        <p
          class="m-0 font-sans text-ui text-fg-secondary max-w-prose"
          data-testid="agent-access-lapsed"
        >
          Your paid time has ended, so agents' changes to what you marked trusted come to you for
          review. Add time under Plan and they land straight away again.
        </p>
      </Show>

      <p class="m-0 font-sans text-caption text-fg-tertiary max-w-prose">
        To set a level, right-click a folder or note in the explorer, or press and hold on a touch
        screen. Making something private takes it back out of what agents can read. It cannot undo
        what an agent has already read.
      </p>
    </SettingsCard>
  );
}
