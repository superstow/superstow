import { createSignal, Show } from "solid-js";
import { Badge, type BadgeTone } from "@/components/primitives/Badge";
import type { Account } from "@/lib/api/types";
import { relativeTime, shortDate } from "@/lib/format/datetime";
import { SettingRow, SettingsCard } from "./SettingsCard";

type Props = {
  account: Account;
};

const STATUS_LABEL: Record<Account["status"], string> = {
  active: "Active",
  lapsed: "Lapsed",
  closed_pending: "Closing",
  closed: "Closed",
};

const STATUS_TONE: Record<Account["status"], BadgeTone> = {
  active: "success",
  lapsed: "default",
  closed_pending: "danger",
  closed: "danger",
};

/** The end of paid time while it is still to come. Paid time that has ended
 *  (run out, or taken back by a refund) keeps its date on the account, and
 *  that date is not shown as active. */
function activeUntil(account: Account): string | null {
  const at = account.paid_through_at;
  return at !== null && Date.parse(at) > Date.now() ? at : null;
}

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
    <SettingsCard title="Details">
      <div class="flex flex-col">
        <SettingRow label="Account number">
          <code class="font-mono text-ui text-fg select-all truncate">
            {props.account.account_id}
          </code>
          <button
            type="button"
            class="font-sans text-caption text-fg-tertiary hover:text-fg cursor-pointer underline decoration-hairline-1 underline-offset-2 shrink-0 bg-transparent border-none p-0"
            onClick={onCopy}
          >
            {copied() ? "copied ✓" : "copy"}
          </button>
        </SettingRow>

        <SettingRow label="Status">
          <Badge tone={STATUS_TONE[props.account.status]}>
            {STATUS_LABEL[props.account.status]}
          </Badge>
        </SettingRow>

        <Show when={activeUntil(props.account)}>
          {(until) => (
            <SettingRow label="Active until">
              <span class="font-sans text-ui text-fg">{shortDate(until())}</span>
            </SettingRow>
          )}
        </Show>

        <Show when={props.account.last_login_at}>
          <SettingRow label="Last login">
            <span class="font-sans text-ui text-fg">
              {relativeTime(props.account.last_login_at as string)}
            </span>
          </SettingRow>
        </Show>
      </div>
    </SettingsCard>
  );
}
