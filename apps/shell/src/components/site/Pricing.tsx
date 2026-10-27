import { A } from "@solidjs/router";
import { For, type JSX } from "solid-js";
import { LinkButton } from "@/components/primitives/Button";
import {
  cheapestDuration,
  DURATIONS,
  durationLabel,
  formatBytes,
  PLANS,
  perMonth,
} from "@/lib/billing/plans";
import { levelInfo } from "@/lib/folders/access-levels";
import { Section } from "./Section";

type Row = { readonly label: string; readonly free: JSX.Element; readonly paid: JSX.Element };

/** The three ways a note is handled, and which plans each works on. Names
 *  come from the app's own table, so the page says what the app says. */
const LEVEL_ROWS: ReadonlyArray<Row & { readonly can: string }> = [
  {
    label: levelInfo("private").label,
    can: "Nothing. They can't see the note, or tell that it exists.",
    free: "Yes",
    paid: "Yes",
  },
  {
    label: levelInfo("shared").label,
    can: "Read it and propose changes. Nothing changes until you accept.",
    free: "Yes",
    paid: "Yes",
  },
  {
    label: levelInfo("trusted").label,
    can: "Read it and write to it directly. Every write records the agent and model behind it, and can be undone.",
    free: "Behaves as Shared",
    paid: "Yes",
  },
];

const ROWS: ReadonlyArray<Row> = [
  { label: "Notes, folders, editor, search", free: "Everything", paid: "Everything" },
  { label: "End-to-end encryption", free: "Yes", paid: "Yes" },
  {
    label: "Storage",
    free: formatBytes(PLANS.free.storageBytes),
    paid: formatBytes(PLANS.paid.storageBytes),
  },
  { label: "Connected agents (bridges)", free: String(PLANS.free.bridges), paid: "No limit" },
  { label: "Earlier versions of a note", free: "30 days", paid: "All of them" },
  { label: "Import and export", free: "Yes", paid: "Yes" },
];

/** Answers are functions: one renders a router link, which may only be
 *  created inside the router, never when this module loads. */
const FAQ: ReadonlyArray<{ readonly q: string; readonly a: () => JSX.Element }> = [
  {
    q: "What happens when my time runs out?",
    a: () =>
      "Your account goes back to the free limits. Nothing is locked or deleted. If you store more than the free plan holds, you can still read, move, share, shorten, export and delete; anything that adds text waits until there is room or you add time.",
  },
  {
    q: "Is it a subscription?",
    a: () =>
      "No. You buy time up front and it never renews by itself. Buying more while you have time left adds to the end of it.",
  },
  {
    q: "Who handles the payment?",
    a: () =>
      "Polar, our merchant of record. They take the payment, send the receipt and handle sales tax and VAT. They ask for an email for the receipt; we do not keep it, and never see your card.",
  },
  {
    q: "Do I need to pay to use agents?",
    a: () =>
      "No. On the free plan an agent reads what you share and proposes changes for you to review, through one connected bridge. Paid time lets folders you trust take an agent's writes straight away, and connects every agent you use.",
  },
  {
    q: "Can I run it myself instead?",
    a: () => (
      <>
        Yes. Remstow is open source under the AGPL and runs on your own server. A self-hosted copy
        has no plans and no payments. See the{" "}
        <A href="/security" class="text-fg">
          security page
        </A>{" "}
        for what you take on.
      </>
    ),
  },
];

export function Pricing() {
  return (
    <>
      <Section
        eyebrow="Pricing"
        title="Free to use. Pay for room and for trusted agents, never for privacy."
        lead="Both plans are the same app with the same encryption. Paid time buys more storage, more connected agents, and trusted folders that agents write to directly."
      >
        <div class="overflow-x-auto">
          <table class="w-full border-collapse font-sans text-ui">
            <thead>
              <tr class="text-left">
                <th scope="col" class="py-3 pr-4 font-normal text-fg-tertiary" />
                <th scope="col" class="py-3 px-4 font-normal">
                  <span class="text-h3 text-fg">{PLANS.free.name}</span>
                  <span class="block text-caption text-fg-tertiary">$0</span>
                </th>
                <th scope="col" class="py-3 pl-4 font-normal">
                  <span class="text-h3 text-fg">{PLANS.paid.name}</span>
                  <span class="block text-caption text-fg-tertiary">
                    from {perMonth(cheapestDuration())}
                  </span>
                </th>
              </tr>
            </thead>
            <tbody>
              <For each={ROWS}>
                {(row) => (
                  <tr class="border-t border-hairline-2">
                    <th scope="row" class="py-3 pr-4 text-left font-normal text-fg-secondary">
                      {row.label}
                    </th>
                    <td class="py-3 px-4 text-fg">{row.free}</td>
                    <td class="py-3 pl-4 text-fg">{row.paid}</td>
                  </tr>
                )}
              </For>
            </tbody>
          </table>
        </div>
      </Section>

      <Section
        eyebrow="Agent access"
        title="Every folder is one of three levels. Private is the default."
        lead="You set the level per folder or per note, and can change it at any time."
      >
        <div class="overflow-x-auto">
          <table class="w-full border-collapse font-sans text-ui">
            <thead>
              <tr class="text-left">
                <th scope="col" class="py-3 pr-4 font-normal text-fg-tertiary">
                  Level
                </th>
                <th scope="col" class="py-3 px-4 font-normal text-fg-tertiary">
                  What agents can do
                </th>
                <th scope="col" class="py-3 px-4 font-normal text-fg-tertiary">
                  {PLANS.free.name}
                </th>
                <th scope="col" class="py-3 pl-4 font-normal text-fg-tertiary">
                  {PLANS.paid.name}
                </th>
              </tr>
            </thead>
            <tbody>
              <For each={LEVEL_ROWS}>
                {(row) => (
                  <tr class="border-t border-hairline-2 align-top">
                    <th scope="row" class="py-3 pr-4 text-left font-normal text-fg">
                      {row.label}
                    </th>
                    <td class="py-3 px-4 text-fg-secondary min-w-[16rem]">{row.can}</td>
                    <td class="py-3 px-4 text-fg">{row.free}</td>
                    <td class="py-3 pl-4 text-fg">{row.paid}</td>
                  </tr>
                )}
              </For>
            </tbody>
          </table>
        </div>
        <p class="font-sans text-caption text-fg-tertiary mt-4 mb-0">
          On Free you can still mark a folder trusted. Agents' writes to it wait for your review, as
          they do in a shared folder.
        </p>
      </Section>

      <Section
        eyebrow="Paid time"
        title="Prepaid. No subscription, no auto-renew."
        lead="Prices in US dollars, plus tax where it applies, added at checkout."
      >
        <ul class="list-none p-0 m-0 grid grid-cols-2 md:grid-cols-4 gap-4">
          <For each={DURATIONS}>
            {(d) => (
              <li class="border border-hairline-2 rounded-lg p-5 flex flex-col gap-1">
                <span class="font-sans text-ui text-fg-secondary">{durationLabel(d.months)}</span>
                <span class="font-serif text-h1 text-fg">${d.dollars}</span>
                <span class="font-sans text-caption text-fg-tertiary">{perMonth(d)}</span>
              </li>
            )}
          </For>
        </ul>
        <div class="flex flex-wrap gap-3 mt-8">
          <LinkButton href="/signup" size="lg">
            Start free
          </LinkButton>
          <LinkButton href="/settings#plan" size="lg" variant="secondary">
            Add time to your account
          </LinkButton>
        </div>
      </Section>

      <Section eyebrow="Questions" width="prose">
        <div class="flex flex-col">
          <For each={FAQ}>
            {(item) => (
              <details class="border-t border-hairline-2 py-4 group">
                <summary class="cursor-pointer font-sans text-body text-fg list-none flex justify-between gap-4 rounded-sm focus-ring">
                  {item.q}
                  <span
                    class="i-iconoir-nav-arrow-down icon-md text-fg-tertiary transition-transform group-open:rotate-180"
                    aria-hidden="true"
                  />
                </summary>
                <p class="font-sans text-ui text-fg-secondary leading-relaxed mt-3 mb-0">
                  {item.a()}
                </p>
              </details>
            )}
          </For>
        </div>
      </Section>
    </>
  );
}
