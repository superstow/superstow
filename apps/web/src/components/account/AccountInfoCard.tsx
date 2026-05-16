import { createSignal, Show } from "solid-js";
import { Card } from "@/components/primitives/Card";
import { Eyebrow } from "@/components/primitives/Eyebrow";
import type { Account } from "@/lib/api/types";
import { relativeTime, shortDate } from "@/lib/format/datetime";

type Props = {
  account: Account;
};

const STATUS_LABEL: Record<Account["status"], string> = {
  active: "Active",
  lapsed: "Lapsed",
  closed_pending: "Closing",
  closed: "Closed",
};

const STATUS_TONE: Record<Account["status"], string> = {
  active: "text-success",
  lapsed: "text-fg-secondary",
  closed_pending: "text-danger",
  closed: "text-danger",
};

export function AccountInfoCard(props: Props) {
  const [copied, setCopied] = createSignal(false);

  async function onCopy() {
    try {
      await navigator.clipboard.writeText(props.account.account_id);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // best-effort — value is visible in the DOM for manual copy.
    }
  }

  return (
    <Card elevation="flat" class="flex flex-col gap-5">
      <Eyebrow>Account</Eyebrow>

      <div class="grid grid-cols-[max-content_1fr] gap-x-8 gap-y-3 items-center">
        <span class="font-sans text-caption text-fg-tertiary">Number</span>
        <div class="flex items-center gap-3">
          <code class="font-mono text-ui text-fg select-all">{props.account.account_id}</code>
          <button
            type="button"
            class="font-sans text-caption text-fg-tertiary hover:text-fg cursor-pointer underline decoration-hairline-1 underline-offset-2"
            onClick={onCopy}
          >
            {copied() ? "copied ✓" : "copy"}
          </button>
        </div>

        <span class="font-sans text-caption text-fg-tertiary">Status</span>
        <span class={`font-sans text-ui ${STATUS_TONE[props.account.status]}`}>
          {STATUS_LABEL[props.account.status]}
        </span>

        <Show when={props.account.paid_through_at}>
          <span class="font-sans text-caption text-fg-tertiary">Active until</span>
          <span class="font-sans text-ui text-fg">
            {shortDate(props.account.paid_through_at as string)}
          </span>
        </Show>

        <Show when={props.account.last_login_at}>
          <span class="font-sans text-caption text-fg-tertiary">Last login</span>
          <span class="font-sans text-ui text-fg-secondary">
            {relativeTime(props.account.last_login_at as string)}
          </span>
        </Show>
      </div>
    </Card>
  );
}
