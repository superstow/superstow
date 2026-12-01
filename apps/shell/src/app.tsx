import { Router, useNavigate } from "@solidjs/router";
import { FileRoutes } from "@solidjs/start/router";
import { onCleanup, onMount, Suspense } from "solid-js";
import { createToastStack, ToastHost } from "@/components/primitives/Toast";
import { listenForNotificationTaps } from "@/lib/push/notification-taps";
import { registerServiceWorker } from "@/lib/pwa";
import { getThemePreference, resolveTheme, watchSystemTheme } from "@/lib/theme";
import "virtual:uno.css";
import "./styles/reset.css";
import "./styles/tokens-primitive.css";
import "./styles/tokens-roles.css";
import "./styles/themes/superstow-dark.css";
import "./styles/themes/superstow-light.css";
import "./styles/global.css";
import "./styles/editor.css";
import "./styles/proposal.css";
import "./styles/history.css";
import "./styles/shell.css";
import "./styles/site.css";

export default function App() {
  // App-wide notices that belong to no one screen: a new version waiting.
  // Shown, with every screen's toasts, by the one stack below.
  const notices = createToastStack();

  onMount(() => {
    registerServiceWorker((apply) =>
      notices.push({
        id: "new-version",
        message: "A new version of Superstow is ready.",
        action: { label: "Reload", onAct: apply },
        durationMs: Number.POSITIVE_INFINITY,
      }),
    );
    // Apply the stored preference, defaulting to whatever the OS asks for.
    // This used to hard-set dark, because light was an untuned inversion and
    // not worth offering; it is a real ramp now, so the preference decides.
    document.documentElement.dataset.theme = resolveTheme(getThemePreference());
    // Only matters while the preference is "system", where the OS flipping
    // mid-session should flip the app with it.
    onCleanup(watchSystemTheme());
  });

  return (
    <>
      <Router
        root={(props) => (
          <>
            <NotificationTaps />
            <Suspense>{props.children}</Suspense>
          </>
        )}
      >
        <FileRoutes />
      </Router>
      <ToastHost />
    </>
  );
}

/** A tap on a notification, shown in this window by routing, never a page
 *  load, which would lock the app (see `notification-taps.ts`). */
function NotificationTaps() {
  const navigate = useNavigate();
  onMount(() => onCleanup(listenForNotificationTaps((path) => navigate(path))));
  return null;
}
