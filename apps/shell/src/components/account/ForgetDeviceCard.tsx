import { createSignal, Show } from "solid-js";
import { Button } from "@/components/primitives/Button";
import { flushOpenEditors } from "@/lib/notes/unsaved-edits";
import { turnOffPush } from "@/lib/push/push";
import { tellOtherTabs } from "@/lib/session/other-tabs";
import { useSessionNav } from "@/lib/session-nav";
import { transport } from "@/lib/transport";
import { SettingMessage, SettingsCard } from "./SettingsCard";

/**
 * Settings, Agents: the last resort for a sharing record that will not open or has
 * gone wrong. It runs only from the second button, which only the first one shows.
 */
export function ForgetDeviceCard() {
  const { lockVault } = useSessionNav();
  const [confirming, setConfirming] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);

  async function forget() {
    setBusy(true);
    setError(null);
    // The key kept for a reload goes at once, before the save below is waited
    // on, so a tab closed meanwhile does not leave it on this device. The other
    // tabs lock now too, saving what they have open first.
    transport.forgetKept();
    tellOtherTabs({ kind: "locked", reason: "forgot" });
    try {
      // Typing not yet saved needs the key to be sealed, and the record to be sealed
      // against: after this the page has neither. Capped, as Lock vault's wait is.
      await flushOpenEditors();
      // Only the sharing record goes. Open folders, bookmarks and tabs are kept,
      // as a sign-out keeps them: they say nothing about sharing.
      await transport.forgetDevice();
      // Forgetting the device stops its notifications too.
      await turnOffPush();
      lockVault("forgot", { othersTold: true });
    } catch {
      setError(
        "This browser's storage did not hear back, so the record may or may not be gone. Try again.",
      );
      setBusy(false);
    }
  }

  return (
    <SettingsCard
      title="Forget this device"
      description={
        <>
          Deletes what this device remembers about sharing for your account, and locks. For when
          that record will not open, or you no longer want it here.
        </>
      }
      data-testid="forget-device"
    >
      <Show
        when={confirming()}
        fallback={
          <div>
            <Button variant="secondary" size="sm" onClick={() => setConfirming(true)}>
              Forget this device
            </Button>
          </div>
        }
      >
        <p class="m-0 font-sans text-ui text-fg-secondary">
          This browser forgets what it has learned about your sharing, such as which bridges you
          disconnected here, and trusts what the server shows it, as a new device would. Your notes
          and your bridges are not changed. You may be asked to Re-secure sharing on your next
          unlock.
        </p>
        <div class="flex gap-2">
          <Button variant="danger" size="sm" disabled={busy()} onClick={() => void forget()}>
            {busy() ? "Forgetting…" : "Forget and lock"}
          </Button>
          <Button
            variant="secondary"
            size="sm"
            disabled={busy()}
            onClick={() => setConfirming(false)}
          >
            Cancel
          </Button>
        </div>
      </Show>
      <Show when={error()}>{(msg) => <SettingMessage tone="error">{msg()}</SettingMessage>}</Show>
    </SettingsCard>
  );
}
