import { createSignal, Show } from "solid-js";
import { Button } from "@/components/primitives/Button";
import { flushOpenEditors } from "@/lib/notes/unsaved-edits";
import { turnOffPush } from "@/lib/push/push";
import { useSessionNav } from "@/lib/session-nav";
import { forgetAccountPrefs, openPrefsSlot } from "@/lib/theme";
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
    // on, so a tab closed meanwhile does not leave it on this device.
    transport.forgetKept();
    try {
      // Typing not yet saved needs the key to be sealed, and the record to be sealed
      // against: after this the page has neither. Capped, as Lock vault's wait is.
      await flushOpenEditors();
      const prefsSlot = openPrefsSlot();
      await transport.forgetDevice();
      // What this browser remembers of how you work goes with it.
      if (prefsSlot) forgetAccountPrefs(prefsSlot);
      // Forgetting the device stops its notifications too.
      await turnOffPush();
      lockVault("forgot");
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
            <Button variant="ghost" size="sm" onClick={() => setConfirming(true)}>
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
          <Button variant="ghost" size="sm" disabled={busy()} onClick={() => setConfirming(false)}>
            Cancel
          </Button>
        </div>
      </Show>
      <Show when={error()}>{(msg) => <SettingMessage tone="error">{msg()}</SettingMessage>}</Show>
    </SettingsCard>
  );
}
