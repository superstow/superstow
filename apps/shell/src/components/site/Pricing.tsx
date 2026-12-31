import { A } from "@solidjs/router";
import { For, type JSX, Show } from "solid-js";
import { LinkButton } from "@/components/primitives/Button";
import {
  cheapestDuration,
  DURATIONS,
  durationLabel,
  formatBytes,
  PAYMENTS_OPEN,
  PLANS,
  perMonth,
  SELF_HOSTED,
} from "@/lib/billing/plans";
import { levelInfo } from "@/lib/folders/access-levels";
import { SOURCE_PUBLIC } from "@/lib/site/source";
import { Section } from "./Section";
import { SignUpFree } from "./SignUp";

/** Self-hosting is offered beside the plans only once the source is out. */
const SELF = SOURCE_PUBLIC;

type Row = {
  readonly label: string;
  readonly free: JSX.Element;
  readonly paid: JSX.Element;
  readonly self: JSX.Element;
};

/** The three ways a note is handled, and which plans each works on. Names
 *  come from the app's own table, so the page says what the app says. */
const LEVEL_ROWS: ReadonlyArray<{
  readonly label: string;
  readonly can: string;
  readonly free: string;
  readonly paid: string;
  readonly self: string;
}> = [
  {
    label: levelInfo("private").label,
    can: "Nothing. They can't see or read the note.",
    free: "Yes",
    paid: "Yes",
    self: "Yes",
  },
  {
    label: levelInfo("shared").label,
    can: "Read it and propose changes, moves and renames included. Nothing changes until you accept.",
    free: "Yes",
    paid: "Yes",
    self: "Yes",
  },
  {
    label: levelInfo("trusted").label,
    can: "Read it and write to it directly. Every write records the agent and model behind it. You can undo an edit from History on the review page for up to 30 days, unless the note's text, its sharing or your shared key has changed since. A new note can be deleted instead.",
    free: "Needs paid time",
    paid: "Yes",
    self: "Yes",
  },
];

/** A plan's bridges, as the table puts them: one bridge serves every app on
 *  its computer, and `null` is no limit. */
export function computersCell(bridges: number | null): string {
  if (bridges === null) return "No limit";
  return bridges === 1 ? "1 computer, all its apps" : `${bridges} computers, all their apps`;
}

const ROWS: ReadonlyArray<Row> = [
  {
    label: "Notes, folders, editor, search",
    free: "Everything",
    paid: "Everything",
    self: "Everything",
  },
  { label: "End-to-end encryption", free: "Yes", paid: "Yes", self: "Yes" },
  {
    label: "Storage",
    free: formatBytes(PLANS.free.storageBytes),
    paid: formatBytes(PLANS.paid.storageBytes),
    self: "Your disk",
  },
  {
    label: "Connected agents (bridges)",
    free: computersCell(PLANS.free.bridges),
    paid: computersCell(PLANS.paid.bridges),
    self: "No limit",
  },
  {
    label: "Agents' writes land without review (trusted folders)",
    free: "No: every change waits for your review",
    paid: "Yes",
    self: "Yes",
  },
  {
    label: "Earlier versions of a note",
    free: "7 days",
    paid: "90 days",
    self: "All of them",
  },
  { label: "Import and export", free: "Yes", paid: "Yes", self: "Yes" },
];

/** Answers are functions: one renders a router link, which may only be
 *  created inside the router, never when this module loads. */
const FAQ: ReadonlyArray<{ readonly q: string; readonly a: () => JSX.Element }> = [
  {
    q: "What happens when my time runs out?",
    a: () =>
      "Your account goes back to the free limits. Your notes stay. For 30 days after your time runs out, the paid plan's rule for earlier versions still applies (up to 90 days back). After that the free plan's applies: earlier versions of a note older than 7 days are removed, and each note's latest version is always kept. Every version from the last 24 hours is kept; older ones are kept one per editing session, and with paid time, after 30 days, one per day. Agents' writes to folders you trusted wait for your review until you add time. If you store more than the free plan holds, you can still read, share, shorten, export and delete, and usually move notes; anything that takes more room waits until there is room or you add time.",
  },
  {
    q: "Is it a subscription?",
    a: () =>
      "No. You buy time up front and it never renews by itself. Buying more while you have time left adds to the end of it.",
  },
  {
    q: "Can I get a refund?",
    a: () => (
      <>
        Yes, a full refund of any purchase within 14 days of buying it. See the{" "}
        <A href="/refunds" class="text-fg">
          refund policy
        </A>{" "}
        for how to ask.
      </>
    ),
  },
  {
    q: "Who handles the payment?",
    a: () =>
      "Dodo Payments, the merchant of record. They take the payment, send the receipt and handle sales tax and VAT. They ask for what the receipt and the tax need, such as your email and billing address; Superstow does not keep any of it, and never receives your full card number.",
  },
  {
    q: "Do I need to pay to use agents?",
    a: () =>
      `No. On the free plan an agent reads what you share and proposes changes for you to review, through one connected bridge, which every app on one computer can use. Paid time lets you mark folders trusted, so an agent's writes land straight away, and connects agents on every computer you use.${SELF ? " A self-hosted copy does both, free." : ""}`,
  },
];

/** Asked only once there is a published source to run. */
const SELF_HOSTING_FAQ: ReadonlyArray<{ readonly q: string; readonly a: () => JSX.Element }> = [
  {
    q: "Can I run it myself instead?",
    a: () => (
      <>
        Yes. Superstow is open source under the AGPL and runs on your own server. A self-hosted copy
        has every feature and no limits: no plans and no payments. There is no ready-made installer
        yet, so you build it from the source and put it behind a web server of your own. See the{" "}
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
        lead={`${SELF ? "Self-hosting is free and has every feature, with no limits. On the hosted service, both" : "Both"} plans are the same app with the same encryption; paid time buys more room, agents on every computer you use, and trusted folders.`}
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
                <th scope="col" class="py-3 px-4 font-normal">
                  <span class="text-h3 text-fg">{PLANS.paid.name}</span>
                  <span class="block text-caption text-fg-tertiary">
                    from {perMonth(cheapestDuration())}
                  </span>
                </th>
                <Show when={SELF}>
                  <th scope="col" class="py-3 pl-4 font-normal">
                    <span class="text-h3 text-fg">{SELF_HOSTED.name}</span>
                    <span class="block text-caption text-fg-tertiary">$0, on your server</span>
                  </th>
                </Show>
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
                    <td class="py-3 px-4 text-fg">{row.paid}</td>
                    <Show when={SELF}>
                      <td class="py-3 pl-4 text-fg">{row.self}</td>
                    </Show>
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
        {/* A phone has no room for five columns: the same rows, stacked. */}
        <ul class="md:hidden list-none p-0 m-0 font-sans">
          <For each={LEVEL_ROWS}>
            {(row) => (
              <li class="border-t border-hairline-2 py-4">
                <p class="m-0 text-ui text-fg">{row.label}</p>
                <p class="m-0 mt-1 text-ui text-fg-secondary">{row.can}</p>
                <p class="m-0 mt-2 text-caption text-fg-tertiary">
                  {`${PLANS.free.name}: ${row.free} · ${PLANS.paid.name}: ${row.paid}${SELF ? ` · ${SELF_HOSTED.name}: ${row.self}` : ""}`}
                </p>
              </li>
            )}
          </For>
        </ul>
        <div class="hidden md:block">
          <table class="w-full border-collapse font-sans text-ui">
            <thead>
              <tr class="text-left">
                <th scope="col" class="py-3 pr-4 font-normal text-fg-tertiary">
                  Level
                </th>
                <th scope="col" class="py-3 px-4 font-normal text-fg-tertiary">
                  What agents can do
                </th>
                <th scope="col" class="py-3 px-4 font-normal text-fg-tertiary whitespace-nowrap">
                  {PLANS.free.name}
                </th>
                <th scope="col" class="py-3 px-4 font-normal text-fg-tertiary whitespace-nowrap">
                  {PLANS.paid.name}
                </th>
                <Show when={SELF}>
                  <th scope="col" class="py-3 pl-4 font-normal text-fg-tertiary whitespace-nowrap">
                    {SELF_HOSTED.name}
                  </th>
                </Show>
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
                    <td class="py-3 px-4 text-fg whitespace-nowrap">{row.free}</td>
                    <td class="py-3 px-4 text-fg whitespace-nowrap">{row.paid}</td>
                    <Show when={SELF}>
                      <td class="py-3 pl-4 text-fg whitespace-nowrap">{row.self}</td>
                    </Show>
                  </tr>
                )}
              </For>
            </tbody>
          </table>
        </div>
        <p class="font-sans text-caption text-fg-tertiary mt-4 mb-0">
          If your paid time runs out, folders you trusted stay marked. Agents' writes to them wait
          for your review until you add time. For 30 days after your time runs out, the paid plan's
          rule for earlier versions still applies (up to 90 days back); then the free plan's 7 days
          apply.
        </p>
      </Section>

      <Section
        eyebrow="Paid time"
        title="Prepaid. No subscription, no auto-renew."
        lead="Prices in US dollars, with any sales tax or VAT included."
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
        <p class="font-sans text-caption text-fg-tertiary mt-4 mb-0">
          A full refund of any purchase within 14 days of buying it: see the{" "}
          <A href="/refunds" class="text-fg-secondary">
            refund policy
          </A>
          .
        </p>
        <Show when={!PAYMENTS_OPEN}>
          <p class="font-sans text-body text-fg mt-8 mb-0">
            Paid plans open soon. The free plan is open now.
          </p>
        </Show>
        <div class="flex flex-wrap items-center gap-x-6 gap-y-3 mt-8">
          <SignUpFree />
          <Show when={PAYMENTS_OPEN}>
            <LinkButton href="/settings#plan" size="lg" variant="secondary">
              Add time to your account
            </LinkButton>
          </Show>
        </div>
      </Section>

      <Section eyebrow="Questions" width="prose">
        <div class="flex flex-col">
          <For each={SELF ? [...FAQ, ...SELF_HOSTING_FAQ] : FAQ}>
            {(item) => (
              <details class="disclosure border-t border-hairline-2 py-4 group">
                <summary class="cursor-pointer font-sans text-body text-fg list-none flex justify-between items-start gap-4 rounded-sm focus-ring">
                  <span class="flex-1 min-w-0 text-left">{item.q}</span>
                  <span
                    class="i-iconoir-nav-arrow-down icon-md shrink-0 text-fg-tertiary transition-transform group-open:rotate-180"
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
