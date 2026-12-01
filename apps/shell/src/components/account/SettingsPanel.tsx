import { useLocation } from "@solidjs/router";
import { createEffect, type JSX, on, onCleanup } from "solid-js";
import { PageHeader } from "@/components/primitives/PageHeader";
import { revealHash } from "@/lib/ui/reveal-hash";
import { AccountPanel } from "./AccountPanel";
import { AgentAccessCard } from "./AgentAccessCard";
import { AppearanceCard } from "./AppearanceCard";
import { BridgesCard } from "./BridgesCard";
import { ExportCard } from "./ExportCard";
import { ForgetDeviceCard } from "./ForgetDeviceCard";
import { IdleLockCard } from "./IdleLockCard";
import { ImportCard } from "./ImportCard";
import { NoticesCard } from "./NoticesCard";
import { NotificationsCard } from "./NotificationsCard";
import { PlanCard } from "./PlanCard";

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
    <div class="mx-auto w-full max-w-3xl px-4 sm:px-8 py-12 flex flex-col gap-16">
      <PageHeader title="Settings" description="Appearance, agents, and your account." />

      <SettingsSection id="preferences" label="Preferences">
        <div class="flex flex-col gap-4">
          <AppearanceCard />
          <IdleLockCard />
          <NoticesCard />
          <NotificationsCard />
        </div>
      </SettingsSection>

      {/* Agents: what they may do (one level per folder or note), and how
          they connect. */}
      <SettingsSection id="agents" label="Agents">
        <div class="flex flex-col gap-4">
          <AgentAccessCard />
          <BridgesCard />
          <ForgetDeviceCard />
        </div>
      </SettingsSection>

      <SettingsSection id="notes" label="Your notes">
        <div class="flex flex-col gap-4">
          <ImportCard />
          <ExportCard />
        </div>
      </SettingsSection>

      <SettingsSection id="plan-section" label="Plan">
        <PlanCard />
      </SettingsSection>

      <SettingsSection id="account" label="Account">
        <AccountPanel />
      </SettingsSection>
    </div>
  );
}

/** One titled group on the Settings page: a quiet label over its cards, so
 *  the cards' own titles carry the weight. The id is the anchor other pages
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
      class="flex flex-col gap-3 scroll-mt-6"
    >
      <h2
        id={`${props.id}-label`}
        class="m-0 font-mono font-normal text-caption tracking-[0.13em] text-fg-tertiary uppercase"
      >
        {props.label}
      </h2>
      {props.children}
    </section>
  );
}
