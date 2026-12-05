import { Toggle } from "@/components/primitives/Toggle";
import { noticesEnabled, setNoticesEnabled } from "@/lib/notices/store";
import { SettingRow, SettingsCard } from "./SettingsCard";

/**
 * Settings → Notices. One switch, for this browser (see `UiPrefs`): the bell
 * in the top bar and its list go while it is off.
 */
export function NoticesCard() {
  return (
    <SettingsCard
      title="Notices"
      description={
        <>
          A badge and a short list in the top bar when an agent sends a proposal or saves to a
          trusted note, or a bridge connects or disconnects. They name the bridge and a count, never
          anything from a note. It also says when your paid time is ending or has ended. The switch
          is for this browser only. For when the app is closed, see Notifications.
        </>
      }
    >
      <SettingRow label={<span aria-hidden="true">Show notices</span>}>
        <Toggle checked={noticesEnabled()} onChange={setNoticesEnabled} ariaLabel="Show notices" />
      </SettingRow>
    </SettingsCard>
  );
}
