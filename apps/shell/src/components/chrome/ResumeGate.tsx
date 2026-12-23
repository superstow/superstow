import { Navigate } from "@solidjs/router";
import { createSignal, type JSX, Match, onMount, Switch } from "solid-js";
import { unlockUrlReturningTo } from "@/lib/auth/return-to";
import type { ResumeDecision } from "@/lib/idle-lock";
import { resumeSession } from "@/lib/session";
import { transport } from "@/lib/transport";

/**
 * What a locked app page shows while it tries the key kept on this device (see
 * `resumeSession`): nothing, then the page if the key opened, or the lock
 * screen. A key that was kept but whose lock time had passed says so there, and
 * a page that locked itself (and is opened again by Back or a link) says why,
 * and goes back to the page it locked on, not to the one Back reached.
 *
 * Signals, not a resource: a resource settling would re-run the layout above.
 */
export function ResumeGate(props: { readonly here: string; readonly children: () => JSX.Element }) {
  const [outcome, setOutcome] = createSignal<ResumeDecision | null>(null);
  onMount(() => {
    void resumeSession().then(setOutcome);
  });
  return (
    <Switch>
      <Match when={outcome() === "resume"}>{props.children()}</Match>
      <Match when={outcome()}>
        {(decided) => {
          const shown = transport.lockShown(props.here);
          return (
            <Navigate
              href={unlockUrlReturningTo(
                shown?.page ?? props.here,
                decided() === "expired" ? "reload" : (shown?.reason ?? undefined),
              )}
            />
          );
        }}
      </Match>
    </Switch>
  );
}
