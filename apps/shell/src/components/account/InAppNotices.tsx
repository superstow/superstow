import { Show } from "solid-js";
import { Toggle } from "@/components/primitives/Toggle";
import { noticesEnabled, setNoticesEnabled } from "@/lib/notices/store";
import { pushOnHere } from "@/lib/push/push";
import { SettingRow } from "./SettingsCard";

/**
 * Settings, Notifications, the in-app part: one switch, for this browser (see
 * `UiPrefs`). The bell in the top bar and its list go while it is off, unless
 * there is an announcement to show. While it is on and this device could have
 * notifications but has none, a line points at the part below, which turns
 * them on.
 */
export function InAppNotices() {
  return (
    <>
      <p class="m-0 font-sans text-caption text-fg-tertiary">
        A badge and a short list under the bell in the top bar while Superstow is open, when an
        agent sends something for review or saves to a trusted note, or a bridge connects or
        disconnects. It also says when your paid time is ending or has ended. A newer bridge, or a
        disconnect that is not finished, is shown even with this off, until you dismiss it. The
        switch is for this browser only.
      </p>
      <SettingRow label={<span aria-hidden="true">Show in the app</span>}>
        <Toggle
          checked={noticesEnabled()}
          onChange={setNoticesEnabled}
          ariaLabel="Show notifications in the app"
        />
      </SettingRow>
      <Show when={noticesEnabled() && pushOnHere() === false}>
        <p class="m-0 font-sans text-caption text-fg-tertiary">
          This device is not set up for notifications, so agent proposals reach you only while
          Superstow is open. Turn them on below.
        </p>
      </Show>
    </>
  );
}
